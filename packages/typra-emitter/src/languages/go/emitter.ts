/**
 * Go code emitter — Declaration IR → Go source code.
 *
 * Replaces `file.go.njk` Nunjucks template with a typed TypeScript function
 * that walks the TypeDecl tree and produces a complete Go source file.
 *
 * Each file contains one type hierarchy (parent + children).
 * Go has no inheritance — child structs duplicate parent fields.
 * Polymorphic types use interface{} and type switches.
 *
 * Structural blocks emitted per type (in order):
 *   1. Description comment
 *   2. Struct definition
 *   3. Load function
 *   4. Save method
 *   5. ToJSON method
 *   6. ToYAML method
 *   7. FromJSON function
 *   8. FromYAML function
 */

import {
  TypeDecl,
  FieldDecl,
  EnumDef,
  LoadAssignment,
  SaveAssignment,
  PolymorphicDispatchDecl,
  CoercionDecl,
  CoercionAssignment,
  PropertyCategory,
  FactoryDecl,
  MethodStubDecl,
  WireDecl,
  wirePathEntries,
  CollectionHelperDecl,
  EntryShorthandAssignment,
  isClosedPolymorphicDispatch,
  assignmentWireKey,
  discriminatorWireKey,
  fieldWireKey,
  loweringCapabilitiesForTarget,
  resolveFieldLowering,
} from "../../ir/declarations.js";
import {
  isRequiredNullable,
  shouldGuardMissingRequiredField,
  shouldMaterializeCollectionDefault,
  shouldOmitAbsentOnSave,
  shouldPreserveOptionalAbsence,
  shouldRejectAbsentNullableKey,
} from "../../ir/field-emission-policy.js";
import {
  INTEGRAL_SCALAR_TYPES,
  FRACTIONAL_SCALAR_TYPES,
  isIntegralScalar,
  isFractionalScalar,
  isStringEncodedScalar,
  isBooleanScalar,
  orderedEntryShorthandCases,
  entryShorthandTarget,
} from "../../ir/scalar-kinds.js";
import { ExprVisitor, toPascalCase } from "../../ir/visitor.js";
import { flattenInheritance } from "../../ir/inheritance.js";
import {
  buildGoFieldNames,
  goEnumMemberNames,
  goFieldName,
} from "./identifiers.js";

// ============================================================================
// Type maps
// ============================================================================

const GO_TYPE_MAP: Record<string, string> = {
  string: "string",
  number: "float64",
  boolean: "bool",
  int64: "int64",
  int32: "int32",
  int16: "int16",
  int8: "int8",
  safeint: "int64",
  uint64: "uint64",
  uint32: "uint32",
  uint16: "uint16",
  uint8: "uint8",
  float64: "float64",
  float32: "float32",
  integer: "int",
  float: "float64",
  numeric: "float64",
  any: "interface{}",
  unknown: "interface{}",
  dictionary: "map[string]interface{}",
};

/** Go types that need numeric type-switch coercion in Load. */
const NUMERIC_GO_TYPES = new Set([
  "int",
  "int8",
  "int16",
  "int32",
  "int64",
  "uint8",
  "uint16",
  "uint32",
  "uint64",
  "float32",
  "float64",
]);

/** Float Go types get an identity case (v = n) in the type switch. */
const FLOAT_GO_TYPES = new Set(["float32", "float64"]);

// ============================================================================
// Main entry point
// ============================================================================

/**
 * Emit a complete Go source file for a type hierarchy.
 *
 * @param types - All TypeDecls in this file (parent first, then children)
 * @param packageName - Go package name (lowercase)
 * @param visitor - Expression visitor for coercion rendering
 * @param polymorphicTypeNames - Set of type names that are polymorphic bases
 * @param enums - Enum definitions used in this file
 * @param group - Semantic group from TSP source subfolder (used as header comment only; Go stays flat)
 */
export function emitGoFileContent(
  types: TypeDecl[],
  packageName: string,
  visitor: ExprVisitor,
  polymorphicTypeNames: Set<string>,
  enums: EnumDef[] = [],
  group: string = "",
  scalarCoercibleTypeNames: Set<string> = new Set(
    types
      .filter((t) => t.load.coercions.length > 0)
      .map((t) => t.typeName.name),
  ),
  declarationUniverse: TypeDecl[] = types,
): string {
  const lines: string[] = [];

  // Go has no inheritance: flatten transitive base fields into each child struct
  // so inherited (non-discriminator) fields are not dropped. All ancestors live in
  // Ancestors can live in another emitted file, so resolve them from the complete
  // declaration universe rather than assuming every hierarchy is co-located.
  types = flattenInheritance(types, declarationUniverse);

  // Protocol-only files have a simpler header (no JSON/YAML imports)
  const hasNonProtocol = types.some((t) => !t.isProtocol);
  // Serialization imports (encoding/json, yaml) and the fmt/math they pull in
  // are only needed when at least one type in the file actually emits load/save.
  // A file of shape-only (non-`@serializable`) types must not request them, or
  // Go rejects the file for unused imports.
  const anySerialized = types.some((t) => t.serialized);
  const needsContext = types.some((type) =>
    type.methods.some((method) => method.runtimeCancellable),
  );
  const needsNamedCollections = types.some(
    (type) =>
      type.serialized &&
      type.collectionHelpers.some((helper) => helper.hasNameProperty),
  );
  const needsRequiredComplexValidation = types.some(
    (type) =>
      type.serialized &&
      type.fields.some(
        (field) =>
          shouldGuardMissingRequiredField(field) ||
          shouldRejectAbsentNullableKey(field),
      ),
  );
  const needsFmt =
    enums.some((enumDef) => hasParseAliases(enumDef) && !enumDef.isOpen) ||
    types.some((type) => type.serialized && type.polymorphicDispatch) ||
    needsNamedCollections ||
    needsRequiredComplexValidation;
  // math.Trunc is only referenced when a type coerces from both a whole-number and a
  // fractional scalar, since that is the only case needing integral discrimination.
  //
  // The entry-shorthand arms that reference math.Trunc are emitted only for a name-keyed
  // collection (see emitLoadCollectionComplex), so this term has to carry the same
  // hasNameProperty guard. Without it a plain array of an element type that declares an
  // entry shorthand over both integral and fractional scalars requests the import while
  // emitting no use of it, and Go rejects the file for an unused import.
  const needsMath =
    types.some(
      (type) =>
        type.serialized &&
        type.load.coercions.some((c) =>
          INTEGRAL_SCALAR_TYPES.has(c.scalarType),
        ) &&
        type.load.coercions.some((c) =>
          FRACTIONAL_SCALAR_TYPES.has(c.scalarType),
        ) &&
        !type.load.coercions.some(
          (c) => (GO_TYPE_MAP[c.scalarType] || c.scalarType) === "float64",
        ),
    ) ||
    types.some(
      (type) =>
        type.serialized &&
        type.collectionHelpers.some(
          (helper) => helper.hasNameProperty && entryShorthandNeedsMath(helper),
        ),
    );
  if (hasNonProtocol) {
    emitHeader(
      lines,
      packageName,
      group,
      needsFmt,
      needsContext,
      needsNamedCollections,
      needsMath,
      anySerialized,
    );
  } else {
    emitProtocolHeader(lines, packageName, group, needsContext);
  }

  // Emit enum type definitions
  for (const enumDef of enums) {
    emitGoEnum(enumDef, lines);
  }

  // Emit each type in the hierarchy
  for (const type of types) {
    emitTypeBlock(
      type,
      lines,
      visitor,
      polymorphicTypeNames,
      scalarCoercibleTypeNames,
    );
  }

  return emitCleanGoLines(lines);
}

function emitCleanGoLines(lines: string[], suffix = ""): string {
  return lines.map((line) => line.trimEnd()).join("\n") + suffix;
}

// ============================================================================
// File header
// ============================================================================

function emitHeader(
  lines: string[],
  packageName: string,
  group: string = "",
  needsFmt: boolean = false,
  needsContext: boolean = false,
  needsSort: boolean = false,
  needsMath: boolean = false,
  needsSerialization: boolean = true,
): void {
  lines.push("// Code generated by Typra emitter; DO NOT EDIT.");
  if (group) {
    lines.push(`// Group: ${group}`);
  }
  lines.push("");
  lines.push(`package ${packageName}`);
  lines.push("");

  // stdlib imports
  const stdlib: string[] = [];
  if (needsContext) {
    stdlib.push('\t"context"');
  }
  if (needsSerialization) {
    stdlib.push('\t"encoding/json"');
  }
  if (needsFmt) {
    stdlib.push('\t"fmt"');
  }
  if (needsMath) {
    stdlib.push('\t"math"');
  }
  if (needsSort) {
    stdlib.push('\t"sort"');
  }
  // third-party imports
  const thirdParty: string[] = [];
  if (needsSerialization) {
    thirdParty.push('\t"gopkg.in/yaml.v3"');
  }

  if (stdlib.length === 0 && thirdParty.length === 0) {
    return;
  }

  lines.push("import (");
  lines.push(...stdlib);
  if (thirdParty.length > 0) {
    lines.push("");
    lines.push(...thirdParty);
  }
  lines.push(")");
  lines.push("");
}

function emitProtocolHeader(
  lines: string[],
  packageName: string,
  group: string = "",
  needsContext: boolean = false,
): void {
  lines.push("// Code generated by Typra emitter; DO NOT EDIT.");
  if (group) {
    lines.push(`// Group: ${group}`);
  }
  lines.push("");
  lines.push(`package ${packageName}`);
  lines.push("");
  if (needsContext) {
    lines.push('import "context"');
    lines.push("");
  }
}

/**
 * Emit a Go enum type (type alias + const block).
 */
function emitGoEnum(enumDef: EnumDef, lines: string[]): void {
  lines.push(
    `// ${enumDef.name} represents the allowed values for ${enumDef.name}.`,
  );
  lines.push(`type ${enumDef.name} string`);
  lines.push("");
  lines.push("const (");
  const memberNames = goEnumMemberNames(enumDef.values);
  for (const value of enumDef.values) {
    const constName = `${enumDef.name}${memberNames.get(value)}`;
    lines.push(`\t${constName} ${enumDef.name} = ${JSON.stringify(value)}`);
  }
  lines.push(")");
  lines.push("");
  if (hasParseAliases(enumDef)) {
    if (enumDef.isOpen) {
      lines.push(`func Parse${enumDef.name}(value string) ${enumDef.name} {`);
    } else {
      lines.push(
        `func Parse${enumDef.name}(value string) (${enumDef.name}, error) {`,
      );
    }
    lines.push("\tswitch value {");
    for (const value of enumDef.values) {
      lines.push(`\tcase ${JSON.stringify(value)}:`);
      lines.push(
        `\t\treturn ${enumDef.name}${memberNames.get(value)}${enumDef.isOpen ? "" : ", nil"}`,
      );
    }
    for (const [canonical, aliases] of Object.entries(enumDef.parseAliases)) {
      if (aliases.length === 0) continue;
      // Go cases never fall through, so every alias shares one case clause.
      lines.push(
        `\tcase ${aliases.map((alias) => JSON.stringify(alias)).join(", ")}:`,
      );
      lines.push(
        `\t\treturn ${enumDef.name}${memberNames.get(canonical)}${enumDef.isOpen ? "" : ", nil"}`,
      );
    }
    lines.push("\tdefault:");
    if (enumDef.isOpen) {
      lines.push(`\t\treturn ${enumDef.name}(value)`);
    } else {
      lines.push(
        `\t\treturn "", fmt.Errorf("invalid ${enumDef.name} value: %s", value)`,
      );
    }
    lines.push("\t}");
    lines.push("}");
    lines.push("");
  }
}

function hasParseAliases(enumDef: EnumDef): boolean {
  return Object.values(enumDef.parseAliases).some(
    (aliases) => aliases.length > 0,
  );
}

// ============================================================================
// Type block — one complete type definition
// ============================================================================

function emitTypeBlock(
  type: TypeDecl,
  lines: string[],
  visitor: ExprVisitor,
  polymorphicTypeNames: Set<string>,
  scalarCoercibleTypeNames: Set<string>,
): void {
  const typeName = type.typeName.name;
  const hasCoercions = type.load.coercions.length > 0;
  const fieldNames = buildGoFieldNames(type.fields.map((field) => field.name));

  // Protocol types → emit as Go interface
  if (type.isProtocol) {
    emitProtocolInterface(type, lines);
    return;
  }

  const isPolymorphicBase = type.polymorphicDispatch !== null;

  // Description comment
  emitDescriptionComment(typeName, type.description, lines);

  // Struct definition
  emitStruct(type, lines, polymorphicTypeNames, fieldNames);
  if (absorbsUnknownIntoBase(type.polymorphicDispatch)) {
    emitRawCloneHelper(typeName, lines);
  }

  // Serialization surface (load/save + format wrappers) is opt-in: emitted only
  // when the type is in the serialization closure of a `@serializable` root.
  if (type.serialized) {
    // Load function
    emitLoadFunction(
      type,
      lines,
      polymorphicTypeNames,
      scalarCoercibleTypeNames,
      fieldNames,
    );

    // Save method
    emitSaveMethod(type, lines, polymorphicTypeNames, fieldNames);
  }

  // ToWire/FromWire route through Save()/Load, which are opt-in on the
  // serialization closure. Emit them only for serialized types with wire
  // mappings — matching the other 6 targets, where wire methods live inside the
  // serialized block. A non-serialized type with `@knownAs` wire mappings has no
  // Save()/Load, so emitting these would reference pruned symbols and break the
  // Go build (issue: Go-only wire-vs-@serializable gate).
  if (type.serialized && type.wire) {
    emitToWireMethod(type, lines);
    emitFromWireMethod(type, lines);
  }

  if (type.serialized) {
    // ToJSON method
    emitToJSON(typeName, lines);

    // ToYAML method
    emitToYAML(typeName, lines);

    // FromJSON function
    emitFromJSON(typeName, isPolymorphicBase, hasCoercions, lines);

    // FromYAML function
    emitFromYAML(typeName, isPolymorphicBase, hasCoercions, lines);
  }

  // Factory functions
  if (type.factories.length > 0) {
    for (const factory of type.factories) {
      emitFactoryFunction(typeName, factory, visitor, lines);
    }
  }

  // Method stubs
  if (type.methods.length > 0) {
    emitMethodStubs(typeName, type.methods, lines);
  }
}

// ============================================================================
// Description comment
// ============================================================================

function emitDescriptionComment(
  typeName: string,
  description: string,
  lines: string[],
): void {
  if (!description) {
    lines.push(`// ${typeName} represents a schema type`);
    return;
  }

  const descLines = description.split(/\r?\n/);
  const firstLine = descLines[0];
  lines.push(`// ${typeName} represents ${firstLine}`);

  for (let i = 1; i < descLines.length; i++) {
    const line = descLines[i];
    if (line.trim() === "") {
      lines.push("//");
    } else {
      lines.push(`// ${line}`);
    }
  }

  // Blank line after description (unless it's "a schema type")
  if (description !== "a schema type") {
    lines.push("");
  }
}

/**
 * True when the base type itself is the lossless carrier for discriminator values that no
 * subtype claims, and therefore needs the `raw` passthrough map.
 *
 * Two shapes qualify. A non-abstract base declares itself as the wildcard variant, so the IR
 * hands back a self-referencing default. An abstract base never gets that default (see
 * `TypeNode.retrievePolymorphicTypes`), but when its discriminator is open the unknown values
 * still have to land somewhere -- and Go has no abstract construct, so the base struct is a
 * perfectly good carrier. Closed dispatches absorb nothing and get no `raw` field.
 */
function absorbsUnknownIntoBase(
  dispatch: PolymorphicDispatchDecl | null | undefined,
): boolean {
  if (!dispatch) {
    return false;
  }
  if (dispatch.defaultVariant) {
    return dispatch.defaultVariant.isSelfReference;
  }
  return !isClosedPolymorphicDispatch(dispatch);
}

function emitRawCloneHelper(typeName: string, lines: string[]): void {
  lines.push(`func clone${typeName}RawValue(value interface{}) interface{} {`);
  lines.push("\tswitch value := value.(type) {");
  lines.push("\tcase map[string]interface{}:");
  lines.push("\t\tresult := make(map[string]interface{}, len(value))");
  lines.push("\t\tfor key, item := range value {");
  lines.push(`\t\t\tresult[key] = clone${typeName}RawValue(item)`);
  lines.push("\t\t}");
  lines.push("\t\treturn result");
  lines.push("\tcase []interface{}:");
  lines.push("\t\tresult := make([]interface{}, len(value))");
  lines.push("\t\tfor index, item := range value {");
  lines.push(`\t\t\tresult[index] = clone${typeName}RawValue(item)`);
  lines.push("\t\t}");
  lines.push("\t\treturn result");
  lines.push("\tdefault:");
  lines.push("\t\treturn value");
  lines.push("\t}");
  lines.push("}");
  lines.push("");
}

// ============================================================================
// Struct definition
// ============================================================================

function emitStruct(
  type: TypeDecl,
  lines: string[],
  polymorphicTypeNames: Set<string>,
  fieldNames: ReadonlyMap<string, string>,
): void {
  const typeName = type.typeName.name;
  lines.push(`type ${typeName} struct {`);

  for (const field of type.fields) {
    const goType = getGoFieldType(field, polymorphicTypeNames);
    const fieldName = fieldNames.get(field.name) ?? goFieldName(field.name);
    const tag = getStructTag(
      fieldWireKey(field),
      shouldPreserveOptionalAbsence(field) && !isRequiredNullable(field),
    );
    lines.push(`\t${fieldName} ${goType} ${tag}`);
  }
  if (absorbsUnknownIntoBase(type.polymorphicDispatch)) {
    lines.push("\traw map[string]interface{}");
  }
  if (type.additionalProperties) {
    lines.push(
      "\t// AdditionalProperties holds undeclared fields so they survive load -> save.",
    );
    lines.push(
      '\tAdditionalProperties map[string]interface{} `json:"-" yaml:"-"`',
    );
  }

  lines.push("}");
  lines.push("");
}

// ============================================================================
// Load function
// ============================================================================

function emitLoadFunction(
  type: TypeDecl,
  lines: string[],
  polymorphicTypeNames: Set<string>,
  scalarCoercibleTypeNames: Set<string>,
  fieldNames: ReadonlyMap<string, string>,
): void {
  const typeName = type.typeName.name;
  const isPolymorphicBase = type.polymorphicDispatch !== null;
  // A closed discriminator has no value left to absorb, so an unrecognized one is
  // an error. `isAbstract` is a separate axis: an abstract base over an open
  // discriminator must still absorb the unknown kind rather than reject it.
  const hasTerminalDispatch =
    type.polymorphicDispatch !== null &&
    isClosedPolymorphicDispatch(type.polymorphicDispatch) &&
    !type.polymorphicDispatch.defaultVariant;
  const hasCoercions = type.load.coercions.length > 0;
  const returnType = isPolymorphicBase ? "interface{}" : typeName;

  // Comment
  lines.push(
    `// Load${typeName} creates a ${typeName} from a map[string]interface{}`,
  );
  if (isPolymorphicBase) {
    lines.push(
      "// Returns interface{} because this is a polymorphic base type that can resolve to different child types",
    );
  }

  // Signature
  lines.push(
    `func Load${typeName}(data interface{}, ctx *LoadContext) (${returnType}, error) {`,
  );

  // The body is assembled into a separate buffer so the `ctx == nil` guard can be
  // elided for leaf loaders that never touch `ctx`. Go's LoadContext has no
  // ProcessInput hook (unlike the other targets), so when the body neither threads
  // `ctx` into a nested load nor calls `ctx.At(...)` for a required-field path, the
  // `ctx = NewLoadContext()` assignment is a dead store that CodeQL flags
  // (go/useless-assignment-to-local). The `ctx *LoadContext` parameter is always
  // retained so the loader API stays uniform across every generated type.
  const body: string[] = [];

  if (!hasTerminalDispatch) {
    const explicitCollectionDefaults = type.fields.filter((field) =>
      shouldMaterializeCollectionDefault(field, "explicit-only"),
    );
    if (explicitCollectionDefaults.length === 0) {
      body.push(`\tresult := ${typeName}{}`);
    } else {
      body.push(`\tresult := ${typeName}{`);
      for (const field of explicitCollectionDefaults) {
        body.push(
          `\t\t${goFieldName(field.name)}: ${getGoFieldType(field, polymorphicTypeNames)}{},`,
        );
      }
      body.push("\t}");
    }
    body.push("");
  }

  // 1. Coercions
  if (hasCoercions) {
    emitCoercions(type.load.coercions, typeName, body);
  }

  // 2. Polymorphic dispatch
  let terminated = false;
  if (type.polymorphicDispatch) {
    emitPolymorphicDispatch(typeName, type.polymorphicDispatch, body);
    if (hasTerminalDispatch) {
      terminated = true;
    }
  }

  if (!terminated) {
    // 3. Map loading
    body.push("\t// Load from map");
    body.push("\tif m, ok := data.(map[string]interface{}); ok {");

    for (const assign of type.load.assignments) {
      const field = type.fields.find(
        (candidate) => candidate.name === assign.fieldName,
      );
      if (shouldRejectAbsentNullableKey(assign)) {
        // Required nullable (#339): the key must be present; an explicit nil is accepted.
        body.push(
          `\t\tif _, exists := m[${goLiteral(assign.sourceName)}]; !exists {`,
        );
        body.push(
          `\t\t\treturn result, fmt.Errorf("%s: missing required field", ctx.At(${goLiteral(assign.sourceName)}).Path)`,
        );
        body.push("\t\t}");
        continue;
      }
      if (!shouldGuardMissingRequiredField(field)) continue;
      body.push(
        `\t\tif requiredValue, exists := m[${goLiteral(assign.sourceName)}]; !exists || requiredValue == nil {`,
      );
      body.push(
        `\t\t\treturn result, fmt.Errorf("%s: missing required field", ctx.At(${goLiteral(assign.sourceName)}).Path)`,
      );
      body.push("\t\t}");
    }

    for (const assign of type.load.assignments) {
      const helper = type.collectionHelpers.find(
        (candidate) => candidate.propertyName === assign.fieldName,
      );
      emitLoadAssignment(
        assign,
        helper,
        polymorphicTypeNames,
        scalarCoercibleTypeNames,
        fieldNames,
        body,
      );
    }
    if (absorbsUnknownIntoBase(type.polymorphicDispatch)) {
      body.push("\t\tresult.raw = make(map[string]interface{}, len(m))");
      body.push("\t\tfor key, value := range m {");
      body.push(`\t\t\tresult.raw[key] = clone${typeName}RawValue(value)`);
      body.push("\t\t}");
      for (const field of type.fields) {
        body.push(`\t\tdelete(result.raw, ${goLiteral(fieldWireKey(field))})`);
      }
    }
    if (type.additionalProperties) {
      body.push(
        "\t\tresult.AdditionalProperties = make(map[string]interface{})",
      );
      body.push("\t\tfor key, value := range m {");
      body.push(
        ...goKnownWireKeyGuard(
          type.additionalProperties.knownWireKeys,
          "\t\t\t",
        ),
      );
      body.push("\t\t\tresult.AdditionalProperties[key] = value");
      body.push("\t\t}");
    }

    if (isPolymorphicBase) {
      body.push("\t} else {");
      body.push(
        `\t\treturn result, fmt.Errorf("invalid ${typeName} input: expected object or supported scalar shorthand, got %T", data)`,
      );
      body.push("\t}");
    } else {
      body.push("\t}");
    }
    body.push("");
    body.push("\treturn result, nil");
  }

  // Dead-store elimination: only emit the guard when the body actually reads the
  // `ctx` variable. String literals are stripped first so a field whose wire name is
  // literally "ctx" (emitted as `m["ctx"]`) can't spuriously keep the guard alive.
  const usesCtx = body.some((line) =>
    /\bctx\b/.test(line.replace(/"(?:[^"\\]|\\.)*"/g, '""')),
  );
  if (usesCtx) {
    lines.push("\tif ctx == nil {");
    lines.push("\t\tctx = NewLoadContext()");
    lines.push("\t}");
  }
  lines.push(...body);
  lines.push("}");
  lines.push("");
}

// ============================================================================
// Polymorphic dispatch
// ============================================================================

/**
 * A declared `*` wildcard carrier (a default variant that is not a base self-reference) absorbs
 * absent, blank, unknown, and non-string discriminators, so the dispatch never emits `fmt.Errorf`.
 * `needsFmt` keys on this too: requesting `fmt` for such a dispatch leaves an unused import (#305).
 */
function hasDeclaredDispatchDefault(
  dispatch: PolymorphicDispatchDecl,
): boolean {
  return Boolean(
    dispatch.defaultVariant && !dispatch.defaultVariant.isSelfReference,
  );
}

function emitPolymorphicDispatch(
  typeName: string,
  dispatch: PolymorphicDispatchDecl,
  lines: string[],
): void {
  const isClosed = isClosedPolymorphicDispatch(dispatch);
  const defaultVariant = dispatch.defaultVariant;
  // A union tolerates an absent/blank discriminator only when it declares an
  // explicit `*` wildcard carrier (declaredDefault: a default variant that is NOT
  // a base self-reference): that catch-all absorbs absent/blank/unknown, so the
  // coerce shorthand (map with no discriminator) hydrates. Closed unions, abstract
  // open carriers, AND non-abstract open unions that fall back to their own base
  // by self-reference all reject absent/blank up front — a blank discriminator
  // names no variant. Unknown NON-blank values still fall through to the declared
  // carrier / self-reference base construction below.
  const declaredDefault = hasDeclaredDispatchDefault(dispatch)
    ? defaultVariant
    : undefined;
  const hasFallback = Boolean(declaredDefault);

  lines.push("\t// Handle polymorphic types based on discriminator");
  lines.push("\tif m, ok := data.(map[string]interface{}); ok {");
  lines.push(
    `\t\tif discriminator, ok := m[${goLiteral(discriminatorWireKey(dispatch))}]; ok {`,
  );
  lines.push("\t\t\tswitch discriminator := discriminator.(type) {");
  lines.push("\t\t\tcase string:");
  if (!hasFallback) {
    lines.push('\t\t\t\tif discriminator == "" {');
    lines.push(
      `\t\t\t\t\treturn nil, fmt.Errorf("invalid ${typeName} discriminator field '${dispatch.discriminatorField}': expected non-blank string")`,
    );
    lines.push("\t\t\t\t}");
  }
  lines.push("\t\t\t\tswitch discriminator {");

  for (const variant of dispatch.variants) {
    lines.push(`\t\t\t\tcase "${variant.value}":`);
    lines.push(`\t\t\t\t\treturn Load${variant.typeName.name}(data, ctx)`);
  }

  // Default (unknown/blank string) variant. A declared `*` carrier absorbs it; a
  // self-referential default falls through to base construction below; a closed
  // union with no default rejects the unknown value.
  if (declaredDefault) {
    lines.push("\t\t\t\tdefault:");
    lines.push(
      `\t\t\t\t\treturn Load${declaredDefault.typeName.name}(data, ctx)`,
    );
  } else if (isClosed && !defaultVariant) {
    lines.push("\t\t\t\tdefault:");
    lines.push(
      `\t\t\t\t\treturn nil, fmt.Errorf("unknown ${typeName} discriminator field '${dispatch.discriminatorField}' value: %s", discriminator)`,
    );
  }

  lines.push("\t\t\t\t}");
  // Non-string discriminator. Route to a declared carrier when present; a
  // self-referential default falls through to base construction; otherwise
  // reject (closed: unknown value; abstract open carrier: blank string).
  if (declaredDefault) {
    lines.push("\t\t\tdefault:");
    lines.push(
      `\t\t\t\treturn Load${declaredDefault.typeName.name}(data, ctx)`,
    );
  } else if (!hasFallback) {
    if (isClosed) {
      lines.push("\t\t\tdefault:");
      lines.push(
        `\t\t\t\treturn nil, fmt.Errorf("unknown ${typeName} discriminator field '${dispatch.discriminatorField}' value: %v", discriminator)`,
      );
    } else {
      lines.push("\t\t\tdefault:");
      lines.push(
        `\t\t\t\treturn nil, fmt.Errorf("invalid ${typeName} discriminator field '${dispatch.discriminatorField}': expected non-blank string")`,
      );
    }
  }
  lines.push("\t\t\t}");
  // Absent discriminator. A declared carrier absorbs it; a self-referential
  // default falls through to base construction below; otherwise reject.
  if (declaredDefault) {
    lines.push("\t\t} else {");
    lines.push(`\t\t\treturn Load${declaredDefault.typeName.name}(data, ctx)`);
    lines.push("\t\t}");
  } else if (!hasFallback) {
    lines.push("\t\t} else {");
    lines.push(
      `\t\t\treturn nil, fmt.Errorf("missing ${typeName} discriminator property: ${dispatch.discriminatorField}")`,
    );
    lines.push("\t\t}");
  } else {
    lines.push("\t\t}");
  }
  lines.push("\t}");
  if (isClosed && !defaultVariant) {
    lines.push(
      `\treturn nil, fmt.Errorf("invalid ${typeName} discriminator property '${dispatch.discriminatorField}': expected non-blank string")`,
    );
  }
}

// ============================================================================
// Coercions
// ============================================================================

function emitCoercions(
  coercions: CoercionDecl[],
  typeName: string,
  lines: string[],
): void {
  lines.push("\t// Handle alternate scalar representations");
  lines.push("\tswitch v := data.(type) {");

  const emitted = new Set<string>();

  for (const coercion of coercions) {
    const goType = GO_TYPE_MAP[coercion.scalarType] || coercion.scalarType;
    emitted.add(goType);
    lines.push(`\tcase ${goType}:`);
    lines.push(`\t\t// Shorthand: ${goType} -> ${typeName}`);
    lines.push(`\t\texpansion := ${coercionExpansion(coercion)}`);
    lines.push(`\t\treturn Load${typeName}(expansion, ctx)`);
  }

  // Decoder-native numeric bridging.
  //
  // The declared scalar types above are the *schema's* nominal types, but a Go type switch
  // sees whatever the decoder produced: encoding/json yields float64 for every JSON number,
  // and gopkg.in/yaml.v3 yields int for integral YAML scalars. Without these cases an
  // `integer`/`float32` coercion never matches a decoded number and the value falls through
  // to the map branch, returning a zero-valued instance.
  const integral = coercions.find((c) =>
    INTEGRAL_SCALAR_TYPES.has(c.scalarType),
  );
  const fractional = coercions.find((c) =>
    FRACTIONAL_SCALAR_TYPES.has(c.scalarType),
  );

  if (integral || fractional) {
    if (!emitted.has("float64")) {
      lines.push("\tcase float64:");
      lines.push(`\t\t// Shorthand: JSON number -> ${typeName}`);
      if (integral && fractional) {
        // Preserve the author's intent: 4 is an integer, 3.14 is a float. Both arrive as
        // float64 from encoding/json, so discriminate on whether a fraction is present.
        lines.push("\t\tif v == math.Trunc(v) {");
        lines.push(`\t\t\texpansion := ${coercionExpansion(integral)}`);
        lines.push(`\t\t\treturn Load${typeName}(expansion, ctx)`);
        lines.push("\t\t}");
        lines.push(`\t\texpansion := ${coercionExpansion(fractional)}`);
        lines.push(`\t\treturn Load${typeName}(expansion, ctx)`);
      } else {
        lines.push(
          `\t\texpansion := ${coercionExpansion((integral ?? fractional)!)}`,
        );
        lines.push(`\t\treturn Load${typeName}(expansion, ctx)`);
      }
    }
    if (!emitted.has("int")) {
      lines.push("\tcase int:");
      lines.push(`\t\t// Shorthand: YAML integer -> ${typeName}`);
      lines.push(
        `\t\texpansion := ${coercionExpansion((integral ?? fractional)!)}`,
      );
      lines.push(`\t\treturn Load${typeName}(expansion, ctx)`);
    }
  }

  lines.push("\t}");
}

/** Render the `map[string]interface{}{...}` expansion literal for one coercion. */
function coercionExpansion(coercion: CoercionDecl): string {
  const entries: string[] = [];
  for (const assign of coercion.assignments) {
    if (assign.isInput) {
      entries.push(`${goLiteral(assignmentWireKey(assign))}: v`);
    } else {
      entries.push(
        `${goLiteral(assignmentWireKey(assign))}: "${assign.literalValue}"`,
      );
    }
  }
  return `map[string]interface{}{${entries.join(", ")}}`;
}

// ============================================================================
// Load assignment (per-property)
// ============================================================================

function emitLoadAssignment(
  assign: LoadAssignment,
  helper: CollectionHelperDecl | undefined,
  polymorphicTypeNames: Set<string>,
  scalarCoercibleTypeNames: Set<string>,
  fieldNames: ReadonlyMap<string, string>,
  lines: string[],
): void {
  const fieldName =
    fieldNames.get(assign.fieldName) ?? goFieldName(assign.fieldName);
  const cat = assign.category;

  switch (cat.kind) {
    case "scalar":
      emitLoadScalar(assign, fieldName, cat.scalarType, lines);
      break;
    case "complex":
      emitLoadComplex(
        assign,
        fieldName,
        cat.typeName,
        polymorphicTypeNames,
        scalarCoercibleTypeNames,
        lines,
      );
      break;
    case "collection_scalar":
      emitLoadCollectionScalar(assign, fieldName, cat.scalarType, lines);
      break;
    case "collection_complex":
      emitLoadCollectionComplex(
        assign,
        helper,
        fieldName,
        cat.typeName,
        polymorphicTypeNames,
        lines,
      );
      break;
    case "dict":
      emitLoadDict(assign, fieldName, polymorphicTypeNames, lines);
      break;
  }
}

function emitLoadScalar(
  assign: LoadAssignment,
  fieldName: string,
  scalarType: string,
  lines: string[],
): void {
  const goType = GO_TYPE_MAP[scalarType] || "interface{}";

  if (NUMERIC_GO_TYPES.has(goType)) {
    emitLoadNumeric(assign, fieldName, goType, lines);
    return;
  }

  if (goType === "interface{}") {
    // any/unknown type
    if (assign.isOptional) {
      lines.push(
        `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil {`,
      );
      lines.push(`\t\t\tresult.${fieldName} = &val`);
      lines.push("\t\t}");
    } else {
      lines.push(
        `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil {`,
      );
      lines.push(`\t\t\tresult.${fieldName} = val`);
      lines.push("\t\t}");
    }
    return;
  }

  if (goType === "bool") {
    if (assign.isOptional) {
      lines.push(
        `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil {`,
      );
      lines.push(`\t\t\tv := val.(bool)`);
      lines.push(`\t\t\tresult.${fieldName} = &v`);
      lines.push("\t\t}");
    } else {
      lines.push(
        `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil {`,
      );
      lines.push(`\t\t\tresult.${fieldName} = val.(bool)`);
      lines.push("\t\t}");
    }
    return;
  }

  // string (and others) — if the field is a named enum type, cast from string
  const castType = assign.enumName ?? goType;
  const useParser =
    assign.enumName && Object.keys(assign.parseAliases).length > 0;
  const parseExpr = useParser
    ? `Parse${assign.enumName}(val.(string))`
    : `${castType}(val.(string))`;
  if (assign.isOptional) {
    lines.push(
      `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil {`,
    );
    if (useParser && !assign.isOpenEnum) {
      lines.push(`\t\t\tv, err := ${parseExpr}`);
      lines.push("\t\t\tif err != nil {");
      lines.push("\t\t\t\treturn result, err");
      lines.push("\t\t\t}");
    } else {
      lines.push(`\t\t\tv := ${parseExpr}`);
    }
    lines.push(`\t\t\tresult.${fieldName} = &v`);
    lines.push("\t\t}");
  } else {
    lines.push(
      `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil {`,
    );
    if (useParser && !assign.isOpenEnum) {
      lines.push(`\t\t\tv, err := ${parseExpr}`);
      lines.push("\t\t\tif err != nil {");
      lines.push("\t\t\t\treturn result, err");
      lines.push("\t\t\t}");
      lines.push(`\t\t\tresult.${fieldName} = v`);
    } else {
      lines.push(`\t\t\tresult.${fieldName} = ${parseExpr}`);
    }
    lines.push("\t\t}");
  }
}

function goNumericCases(
  goType: string,
): Array<{ caseType: string; expr: string }> {
  const isFloat = FLOAT_GO_TYPES.has(goType);

  // Build the coercion cases
  const cases: Array<{ caseType: string; expr: string }> = [];

  // int types: int, int32, int64, float64
  // float types: int, int32, int64, float32, float64
  cases.push({ caseType: "int", expr: `${goType}(n)` });
  cases.push({ caseType: "int32", expr: `${goType}(n)` });
  cases.push({ caseType: "int64", expr: `${goType}(n)` });
  // Sized/unsigned targets also need an identity arm: a saved map hands the typed value back
  // on round-trip, and yaml.v3 decodes integers above math.MaxInt64 as uint64.
  if (!["int", "int32", "int64", "float32", "float64"].includes(goType)) {
    cases.push({ caseType: goType, expr: "n" });
  }

  if (isFloat) {
    // Identity case for float types uses direct assignment
    if (goType === "float32") {
      cases.push({ caseType: "float32", expr: "n" });
      cases.push({ caseType: "float64", expr: `${goType}(n)` });
    } else {
      // float64
      cases.push({ caseType: "float32", expr: `${goType}(n)` });
      cases.push({ caseType: "float64", expr: "n" });
    }
  } else {
    // int types don't include float32
    cases.push({ caseType: "float64", expr: `${goType}(n)` });
  }
  return cases;
}

function emitLoadNumeric(
  assign: LoadAssignment,
  fieldName: string,
  goType: string,
  lines: string[],
): void {
  const cases = goNumericCases(goType);

  if (assign.isOptional) {
    lines.push(
      `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil { // Handle various numeric types from JSON/YAML/roundtrip`,
    );
    lines.push(`\t\t\tvar v ${goType}`);
    lines.push("\t\t\tswitch n := val.(type) {");
    for (const c of cases) {
      lines.push(`\t\t\tcase ${c.caseType}:`);
      lines.push(`\t\t\t\tv = ${c.expr}`);
    }
    lines.push("\t\t\t}");
    lines.push(`\t\t\tresult.${fieldName} = &v`);
    lines.push("\t\t}");
  } else {
    lines.push(
      `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil { // Handle various numeric types from JSON/YAML/roundtrip`,
    );
    lines.push(`\t\t\tvar v ${goType}`);
    lines.push("\t\t\tswitch n := val.(type) {");
    for (const c of cases) {
      lines.push(`\t\t\tcase ${c.caseType}:`);
      lines.push(`\t\t\t\tv = ${c.expr}`);
    }
    lines.push("\t\t\t}");
    lines.push(`\t\t\tresult.${fieldName} = v`);
    lines.push("\t\t}");
  }
}

function emitLoadComplex(
  assign: LoadAssignment,
  fieldName: string,
  typeName: string,
  polymorphicTypeNames: Set<string>,
  scalarCoercibleTypeNames: Set<string>,
  lines: string[],
): void {
  const isPolymorphic = polymorphicTypeNames.has(typeName);
  const acceptsScalarCoercion = scalarCoercibleTypeNames.has(typeName);

  lines.push(
    `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil {`,
  );
  lines.push(`\t\t\tif m, ok := val.(map[string]interface{}); ok {`);
  lines.push(
    `\t\t\t\tloaded, err := Load${typeName}(m, ctx.At(${goLiteral(assign.sourceName)}))`,
  );
  lines.push("\t\t\t\tif err != nil {");
  lines.push("\t\t\t\t\treturn result, err");
  lines.push("\t\t\t\t}");

  if (isPolymorphic) {
    if (assign.isOptional) {
      lines.push(
        `\t\t\t\t// Polymorphic type - keep as interface{} (no pointer needed, interface{} can be nil)`,
      );
    } else {
      lines.push(`\t\t\t\t// Polymorphic type - keep as interface{}`);
    }
    lines.push(`\t\t\t\tresult.${fieldName} = loaded`);
  } else {
    if (assign.isOptional) {
      lines.push(`\t\t\t\tresult.${fieldName} = &loaded`);
    } else {
      lines.push(`\t\t\t\tresult.${fieldName} = loaded`);
    }
  }

  if (acceptsScalarCoercion) {
    lines.push("\t\t\t} else {");
    lines.push(
      `\t\t\t\tloaded, err := Load${typeName}(val, ctx.At(${goLiteral(assign.sourceName)}))`,
    );
    lines.push("\t\t\t\tif err != nil {");
    lines.push("\t\t\t\t\treturn result, err");
    lines.push("\t\t\t\t}");
    if (assign.isOptional && !isPolymorphic) {
      lines.push(`\t\t\t\tresult.${fieldName} = &loaded`);
    } else {
      lines.push(`\t\t\t\tresult.${fieldName} = loaded`);
    }
  }
  lines.push("\t\t\t}");
  lines.push("\t\t}");
}

function emitLoadCollectionScalar(
  assign: LoadAssignment,
  fieldName: string,
  scalarType: string,
  lines: string[],
): void {
  const goType = GO_TYPE_MAP[scalarType] || "interface{}";

  lines.push(
    `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil {`,
  );
  lines.push("\t\t\tswitch arr := val.(type) {");

  if (goType === "interface{}") {
    lines.push("\t\t\tcase []interface{}:");
    lines.push(`\t\t\t\tresult.${fieldName} = arr`);
  } else {
    lines.push("\t\t\tcase []interface{}:");
    lines.push(`\t\t\t\tresult.${fieldName} = make([]${goType}, len(arr))`);
    lines.push("\t\t\t\tfor i, v := range arr {");
    if (NUMERIC_GO_TYPES.has(goType)) {
      // JSON decodes numbers as float64 and YAML as int, so a bare v.(int32) would panic.
      lines.push("\t\t\t\t\tswitch n := v.(type) {");
      for (const c of goNumericCases(goType)) {
        lines.push(`\t\t\t\t\tcase ${c.caseType}:`);
        lines.push(`\t\t\t\t\t\tresult.${fieldName}[i] = ${c.expr}`);
      }
      lines.push("\t\t\t\t\t}");
    } else {
      lines.push(`\t\t\t\t\tresult.${fieldName}[i] = v.(${goType})`);
    }
    lines.push("\t\t\t\t}");
    lines.push(`\t\t\tcase []${goType}:`);
    lines.push(`\t\t\t\tresult.${fieldName} = arr`);
  }

  lines.push("\t\t\t}");
  lines.push("\t\t}");
}

function emitLoadCollectionComplex(
  assign: LoadAssignment,
  helper: CollectionHelperDecl | undefined,
  fieldName: string,
  typeName: string,
  polymorphicTypeNames: Set<string>,
  lines: string[],
): void {
  const isPolymorphic = polymorphicTypeNames.has(typeName);
  const goElemType = isPolymorphic ? "interface{}" : typeName;

  lines.push(
    `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil {`,
  );
  if (helper?.hasNameProperty) {
    lines.push("\t\t\tif named, ok := val.(map[string]interface{}); ok {");
    lines.push("\t\t\t\tkeys := make([]string, 0, len(named))");
    lines.push("\t\t\t\tfor key := range named {");
    lines.push("\t\t\t\t\tkeys = append(keys, key)");
    lines.push("\t\t\t\t}");
    lines.push("\t\t\t\tsort.Strings(keys)");
    lines.push(
      `\t\t\t\tresult.${fieldName} = make([]${goElemType}, 0, len(keys))`,
    );
    lines.push("\t\t\t\tfor _, key := range keys {");
    lines.push("\t\t\t\t\tentry := named[key]");
    lines.push("\t\t\t\t\tif _, invalid := entry.([]interface{}); invalid {");
    lines.push(
      `\t\t\t\t\t\treturn result, fmt.Errorf("%s: invalid named collection entry category array", ctx.At(${goLiteral(assign.sourceName)}).At(key).Path)`,
    );
    lines.push("\t\t\t\t\t}");
    lines.push("\t\t\t\t\titem, ok := entry.(map[string]interface{})");
    lines.push("\t\t\t\t\tif !ok {");
    lines.push("\t\t\t\t\t\titem = map[string]interface{}{}");
    emitGoEntryShorthandArms(helper, lines);
    lines.push("\t\t\t\t\t} else {");
    lines.push("\t\t\t\t\t\tcopy := make(map[string]interface{}, len(item)+1)");
    lines.push("\t\t\t\t\t\tfor itemKey, itemValue := range item {");
    lines.push("\t\t\t\t\t\t\tcopy[itemKey] = itemValue");
    lines.push("\t\t\t\t\t\t}");
    lines.push("\t\t\t\t\t\titem = copy");
    lines.push("\t\t\t\t\t}");
    lines.push('\t\t\t\t\titem["name"] = key');
    lines.push(
      `\t\t\t\t\tloaded, err := Load${typeName}(item, ctx.At(${goLiteral(assign.sourceName)}).At(key))`,
    );
    lines.push("\t\t\t\t\tif err != nil {");
    lines.push("\t\t\t\t\t\treturn result, err");
    lines.push("\t\t\t\t\t}");
    lines.push(
      `\t\t\t\t\tresult.${fieldName} = append(result.${fieldName}, loaded)`,
    );
    lines.push("\t\t\t\t}");
    lines.push("\t\t\t} else if arr, ok := val.([]interface{}); ok {");
  } else {
    lines.push("\t\t\tif arr, ok := val.([]interface{}); ok {");
  }
  lines.push(`\t\t\t\tresult.${fieldName} = make([]${goElemType}, len(arr))`);
  lines.push("\t\t\t\tfor i, v := range arr {");
  lines.push(
    `\t\t\t\t\tloaded, err := Load${typeName}(v, ctx.At(${goLiteral(assign.sourceName)}).AtIndex(i))`,
  );
  lines.push("\t\t\t\t\tif err != nil {");
  lines.push("\t\t\t\t\t\treturn result, err");
  lines.push("\t\t\t\t\t}");
  lines.push(`\t\t\t\t\tresult.${fieldName}[i] = loaded`);
  lines.push("\t\t\t\t}");
  lines.push("\t\t\t}");
  lines.push("\t\t}");
}

function emitLoadDict(
  assign: LoadAssignment,
  fieldName: string,
  polymorphicTypeNames: Set<string>,
  lines: string[],
): void {
  const valueType =
    assign.category.kind === "dict" ? assign.category.valueType : undefined;
  lines.push(
    `\t\tif val, ok := m[${goLiteral(assign.sourceName)}]; ok && val != nil {`,
  );
  if (!valueType || valueType === "unknown") {
    lines.push("\t\t\tif m, ok := val.(map[string]interface{}); ok {");
    lines.push(`\t\t\t\tresult.${fieldName} = m`);
    lines.push("\t\t\t}");
  } else {
    lines.push(
      `\t\t\tif items, ok := val.(${getGoDictFieldType(valueType, polymorphicTypeNames)}); ok {`,
    );
    lines.push(`\t\t\t\tresult.${fieldName} = items`);
    lines.push("\t\t\t} else if m, ok := val.(map[string]interface{}); ok {");
    lines.push(
      `\t\t\t\titems := make(${getGoDictFieldType(valueType, polymorphicTypeNames)}, len(m))`,
    );
    lines.push("\t\t\t\tfor key, item := range m {");
    emitGoDictValueLoad(
      valueType,
      "item",
      "loaded",
      `ctx.At(${goLiteral(assign.sourceName)}).At(key)`,
      polymorphicTypeNames,
      lines,
    );
    lines.push("\t\t\t\t\titems[key] = loaded");
    lines.push("\t\t\t\t}");
    lines.push(`\t\t\t\tresult.${fieldName} = items`);
    lines.push("\t\t\t}");
  }
  lines.push("\t\t}");
}

function emitGoDictValueLoad(
  valueType: string,
  valueExpr: string,
  targetName: string,
  contextExpr: string,
  polymorphicTypeNames: Set<string>,
  lines: string[],
): void {
  const goType = GO_TYPE_MAP[valueType];
  if (goType === "string") {
    lines.push(`\t\t\t\t\t${targetName} := ${valueExpr}.(string)`);
    return;
  }
  if (goType === "bool") {
    lines.push(`\t\t\t\t\t${targetName} := ${valueExpr}.(bool)`);
    return;
  }
  if (goType && NUMERIC_GO_TYPES.has(goType)) {
    lines.push(`\t\t\t\t\tvar ${targetName} ${goType}`);
    lines.push(`\t\t\t\t\tswitch n := ${valueExpr}.(type) {`);
    lines.push("\t\t\t\t\tcase int:");
    lines.push(`\t\t\t\t\t\t${targetName} = ${goType}(n)`);
    lines.push("\t\t\t\t\tcase int32:");
    lines.push(`\t\t\t\t\t\t${targetName} = ${goType}(n)`);
    lines.push("\t\t\t\t\tcase int64:");
    lines.push(`\t\t\t\t\t\t${targetName} = ${goType}(n)`);
    lines.push("\t\t\t\t\tcase float32:");
    lines.push(`\t\t\t\t\t\t${targetName} = ${goType}(n)`);
    lines.push("\t\t\t\t\tcase float64:");
    lines.push(`\t\t\t\t\t\t${targetName} = ${goType}(n)`);
    if (!["int", "int32", "int64", "float32", "float64"].includes(goType)) {
      lines.push(`\t\t\t\t\tcase ${goType}:`);
      lines.push(`\t\t\t\t\t\t${targetName} = n`);
    }
    lines.push("\t\t\t\t\t}");
    return;
  }
  if (goType === "interface{}") {
    lines.push(`\t\t\t\t\t${targetName} := ${valueExpr}`);
    return;
  }
  lines.push(
    `\t\t\t\t\t${targetName}, err := Load${valueType}(${valueExpr}, ${contextExpr})`,
  );
  lines.push("\t\t\t\t\tif err != nil {");
  lines.push("\t\t\t\t\t\treturn result, err");
  lines.push("\t\t\t\t\t}");
  void polymorphicTypeNames;
}

// ============================================================================
// Save method
// ============================================================================

function emitSaveMethod(
  type: TypeDecl,
  lines: string[],
  polymorphicTypeNames: Set<string>,
  fieldNames: ReadonlyMap<string, string>,
): void {
  const typeName = type.typeName.name;

  lines.push(`// Save serializes ${typeName} to map[string]interface{}`);
  lines.push(
    `func (obj ${typeName}) Save(ctx *SaveContext) map[string]interface{} {`,
  );
  lines.push("\tresult := make(map[string]interface{})");
  if (absorbsUnknownIntoBase(type.polymorphicDispatch)) {
    lines.push("\tfor key, value := range obj.raw {");
    lines.push(`\t\tresult[key] = clone${typeName}RawValue(value)`);
    lines.push("\t}");
  }

  for (const assign of type.save.assignments) {
    const helper = type.collectionHelpers.find(
      (candidate) => candidate.propertyName === assign.fieldName,
    );
    emitSaveAssignment(assign, helper, polymorphicTypeNames, fieldNames, lines);
  }
  if (type.additionalProperties) {
    // Undeclared fields follow the declared ones; a declared wire key always wins.
    lines.push("\tfor key, value := range obj.AdditionalProperties {");
    lines.push(
      ...goKnownWireKeyGuard(type.additionalProperties.knownWireKeys, "\t\t"),
    );
    lines.push("\t\tresult[key] = value");
    lines.push("\t}");
  }

  lines.push("");
  lines.push("\treturn result");
  lines.push("}");
  lines.push("");
}

/** `continue`s the enclosing `for key, value := range ...` loop for declared wire keys. */
function goKnownWireKeyGuard(
  knownWireKeys: string[],
  indent: string,
): string[] {
  const keys = [...new Set(knownWireKeys)];
  if (keys.length === 0) return [];
  return [
    `${indent}switch key {`,
    `${indent}case ${keys.map((key) => goLiteral(key)).join(", ")}:`,
    `${indent}\tcontinue`,
    `${indent}}`,
  ];
}

// ============================================================================
// Named-collection entry shorthand
// ============================================================================

/**
 * True when the emitted shorthand switch will reference `math.Trunc`.
 *
 * `encoding/json` decodes every JSON number into `float64`, so a type that can be
 * either integral or fractional has to reconstruct integrality from the value. A
 * type with only one numeric kind needs no discrimination and so no `math` import.
 */
function entryShorthandNeedsMath(helper: CollectionHelperDecl): boolean {
  const cases = helper.entryShorthand?.cases ?? [];
  return (
    cases.some((c) => isIntegralScalar(c.scalarType)) &&
    cases.some((c) => isFractionalScalar(c.scalarType))
  );
}

/**
 * Emit the immediate-scalar branch of a name-keyed collection entry.
 *
 * With `@entryShorthand` declared, each `@coerce` scalar type contributes a type
 * switch case that applies that coercion's constant assignments (typically the
 * discriminator) and routes the raw scalar to the declared value field. Without it,
 * this falls back to the historical single-field assignment.
 *
 * `float64` carries both JSON numeric kinds, so when the declaration admits both
 * integral and fractional scalars that case discriminates with `math.Trunc` — the
 * same bridge the direct-coercion path uses, and for the same decoder reason.
 * `math.Trunc` is preferred over `float64(int64(v))` because the latter is
 * undefined for magnitudes at or above 2^63.
 *
 * These arms are emitted only for a name-keyed collection, so `needsMath` in the
 * header decision must apply the same `hasNameProperty` guard. Keep the two in step:
 * requesting the import without emitting a use makes the generated file fail to build.
 */
function emitGoEntryShorthandArms(
  helper: CollectionHelperDecl,
  lines: string[],
): void {
  const shorthand = helper.entryShorthand;
  const indent = "\t\t\t\t\t\t";

  if (!shorthand || shorthand.cases.length === 0) {
    lines.push(
      `${indent}item[${goLiteral(entryShorthandTarget(helper))}] = entry`,
    );
    return;
  }

  const ordered = orderedEntryShorthandCases(shorthand.cases);
  const integral = ordered.find((c) => isIntegralScalar(c.scalarType));
  const fractional = ordered.find((c) => isFractionalScalar(c.scalarType));

  const assignConstants = (
    entryCase: { assignments: EntryShorthandAssignment[] },
    depth: string,
  ) => {
    for (const a of entryCase.assignments) {
      lines.push(
        `${depth}item[${goLiteral(a.fieldName)}] = ${goLiteral(a.literalValue)}`,
      );
    }
  };

  lines.push(`${indent}switch shorthandValue := entry.(type) {`);

  // yaml.v3 decodes whole numbers as int, so the integral case needs a native arm.
  if (integral) {
    lines.push(`${indent}case int, int32, int64:`);
    assignConstants(integral, `${indent}\t`);
    lines.push(
      `${indent}\titem[${goLiteral(shorthand.valueField)}] = shorthandValue`,
    );
  }

  if (integral && fractional) {
    lines.push(`${indent}case float64:`);
    lines.push(`${indent}\tif shorthandValue == math.Trunc(shorthandValue) {`);
    assignConstants(integral, `${indent}\t\t`);
    lines.push(`${indent}\t} else {`);
    assignConstants(fractional, `${indent}\t\t`);
    lines.push(`${indent}\t}`);
    lines.push(
      `${indent}\titem[${goLiteral(shorthand.valueField)}] = shorthandValue`,
    );
  } else if (fractional) {
    lines.push(`${indent}case float32, float64:`);
    assignConstants(fractional, `${indent}\t`);
    lines.push(
      `${indent}\titem[${goLiteral(shorthand.valueField)}] = shorthandValue`,
    );
  }

  for (const entryCase of ordered) {
    if (
      isIntegralScalar(entryCase.scalarType) ||
      isFractionalScalar(entryCase.scalarType)
    )
      continue;
    const goCase = goScalarSwitchCase(entryCase.scalarType);
    if (!goCase) continue;
    lines.push(`${indent}case ${goCase}:`);
    assignConstants(entryCase, `${indent}\t`);
    lines.push(
      `${indent}\titem[${goLiteral(shorthand.valueField)}] = shorthandValue`,
    );
  }

  lines.push(`${indent}default:`);
  lines.push(
    `${indent}\titem[${goLiteral(shorthand.valueField)}] = shorthandValue`,
  );
  lines.push(`${indent}}`);
}

/** Go type-switch case matching a decoded value of the given non-numeric TypeSpec scalar. */
function goScalarSwitchCase(scalarType: string): string | null {
  if (isStringEncodedScalar(scalarType)) return "string";
  if (isBooleanScalar(scalarType)) return "bool";
  return null;
}

/**
 * Render a coercion constant as a Go literal, preserving its declared JSON type.
 *
 * The target is `map[string]interface{}`, so an untyped constant of any kind is
 * assignable. Stringifying everything here would retype a schema that expands
 * into a boolean or numeric constant.
 */
function goLiteral(value: string | number | boolean | null): string {
  if (value === null) return "nil";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  return JSON.stringify(value);
}

// ============================================================================
// Save assignment (per-property)
// ============================================================================

function emitSaveAssignment(
  assign: SaveAssignment,
  helper: CollectionHelperDecl | undefined,
  polymorphicTypeNames: Set<string>,
  fieldNames: ReadonlyMap<string, string>,
  lines: string[],
): void {
  const fieldName =
    fieldNames.get(assign.fieldName) ?? goFieldName(assign.fieldName);
  const cat = assign.category;

  if (isRequiredNullable(assign)) {
    // Required nullable (#339): the key is always written, as nil when unset.
    lines.push(`\tif obj.${fieldName} == nil {`);
    lines.push(`\t\tresult[${goLiteral(assign.targetName)}] = nil`);
    lines.push("\t}");
  }

  switch (cat.kind) {
    case "scalar":
      emitSaveScalar(assign, fieldName, cat.scalarType, lines);
      break;
    case "complex":
      emitSaveComplex(
        assign,
        fieldName,
        cat.typeName,
        polymorphicTypeNames,
        lines,
      );
      break;
    case "collection_scalar":
      emitSaveCollectionScalar(assign, fieldName, lines);
      break;
    case "collection_complex":
      emitSaveCollectionComplex(
        assign,
        helper,
        fieldName,
        cat.typeName,
        polymorphicTypeNames,
        lines,
      );
      break;
    case "dict":
      emitSaveDict(assign, fieldName, polymorphicTypeNames, lines);
      break;
  }
}

function emitSaveScalar(
  assign: SaveAssignment,
  fieldName: string,
  scalarType: string,
  lines: string[],
): void {
  const goType = GO_TYPE_MAP[scalarType] || "interface{}";

  // Named enum fields must be cast back to string so roundtrip Load can do val.(string)
  const saveExpr = assign.enumName
    ? `string(obj.${fieldName})`
    : `obj.${fieldName}`;
  const saveExprDeref = assign.enumName
    ? `string(*obj.${fieldName})`
    : `*obj.${fieldName}`;

  if (shouldOmitAbsentOnSave(assign, "go")) {
    lines.push(`\tif obj.${fieldName} != nil {`);
    lines.push(
      `\t\tresult[${goLiteral(assign.targetName)}] = ${saveExprDeref}`,
    );
    lines.push("\t}");
  } else {
    lines.push(`\tresult[${goLiteral(assign.targetName)}] = ${saveExpr}`);
  }
}

function emitSaveComplex(
  assign: SaveAssignment,
  fieldName: string,
  typeName: string,
  polymorphicTypeNames: Set<string>,
  lines: string[],
): void {
  const isPolymorphic = polymorphicTypeNames.has(typeName);

  if (isPolymorphic) {
    if (shouldOmitAbsentOnSave(assign, "go")) {
      // Optional polymorphic complex — double nil check pattern
      lines.push(`\tif obj.${fieldName} != nil {`);
      lines.push(
        `\t\t// Handle polymorphic type (stored as interface{} without pointer)`,
      );
      lines.push(`\t\tif obj.${fieldName} != nil {`);
      lines.push(`\t\t\tswitch v := obj.${fieldName}.(type) {`);
      lines.push("\t\t\tcase interface {");
      lines.push("\t\t\t\tSave(*SaveContext) map[string]interface{}");
      lines.push("\t\t\t}:");
      lines.push(
        `\t\t\t\tresult[${goLiteral(assign.targetName)}] = v.Save(ctx)`,
      );
      lines.push("\t\t\tdefault:");
      lines.push(
        `\t\t\t\tresult[${goLiteral(assign.targetName)}] = obj.${fieldName}`,
      );
      lines.push("\t\t\t}");
      lines.push("\t\t}");
      lines.push("\t}");
    } else {
      // Required polymorphic complex — blank line before, type switch
      lines.push("");
      lines.push("\t// Handle polymorphic type via type switch");
      lines.push(`\tswitch v := obj.${fieldName}.(type) {`);
      lines.push("\tcase interface {");
      lines.push("\t\tSave(*SaveContext) map[string]interface{}");
      lines.push("\t}:");
      lines.push(`\t\tresult[${goLiteral(assign.targetName)}] = v.Save(ctx)`);
      lines.push("\tdefault:");
      lines.push(
        `\t\tresult[${goLiteral(assign.targetName)}] = obj.${fieldName}`,
      );
      lines.push("\t}");
    }
  } else {
    if (shouldOmitAbsentOnSave(assign, "go")) {
      lines.push(`\tif obj.${fieldName} != nil {`);
      lines.push(
        `\t\tresult[${goLiteral(assign.targetName)}] = obj.${fieldName}.Save(ctx)`,
      );
      lines.push("\t}");
    } else {
      // Required non-polymorphic complex — blank line before
      lines.push("");
      lines.push(
        `\tresult[${goLiteral(assign.targetName)}] = obj.${fieldName}.Save(ctx)`,
      );
    }
  }
}

function emitSaveCollectionScalar(
  assign: SaveAssignment,
  fieldName: string,
  lines: string[],
): void {
  if (shouldOmitAbsentOnSave(assign, "go")) {
    lines.push(`\tif obj.${fieldName} != nil {`);
    lines.push(
      `\t\tresult[${goLiteral(assign.targetName)}] = obj.${fieldName}`,
    );
    lines.push("\t}");
  } else {
    lines.push(`\tresult[${goLiteral(assign.targetName)}] = obj.${fieldName}`);
  }
}

function emitSaveCollectionComplex(
  assign: SaveAssignment,
  helper: CollectionHelperDecl | undefined,
  fieldName: string,
  typeName: string,
  polymorphicTypeNames: Set<string>,
  lines: string[],
): void {
  const isPolymorphic = polymorphicTypeNames.has(typeName);

  if (shouldOmitAbsentOnSave(assign, "go")) {
    lines.push(`\tif obj.${fieldName} != nil {`);
  }

  lines.push(`\t\tarr := make([]interface{}, len(obj.${fieldName}))`);
  if (isPolymorphic) {
    lines.push(`\t\tfor i, item := range obj.${fieldName} {`);
    lines.push("\t\t\t// Handle polymorphic type via type switch");
    lines.push("\t\t\tswitch v := item.(type) {");
    lines.push("\t\t\tcase interface {");
    lines.push("\t\t\t\tSave(*SaveContext) map[string]interface{}");
    lines.push("\t\t\t}:");
    lines.push("\t\t\t\tarr[i] = v.Save(ctx)");
    lines.push("\t\t\tdefault:");
    lines.push("\t\t\t\tarr[i] = item");
    lines.push("\t\t\t}");
    lines.push("\t\t}");
  } else {
    lines.push(`\t\tfor i, item := range obj.${fieldName} {`);
    lines.push("\t\t\tarr[i] = item.Save(ctx)");
    lines.push("\t\t}");
  }

  if (helper?.hasNameProperty) {
    lines.push("\t\tseenNames := make(map[string]struct{}, len(arr))");
    lines.push("\t\tobjectItems := make(map[string]interface{}, len(arr))");
    lines.push("\t\tlosslessObject := true");
    lines.push("\t\tfor i, serialized := range arr {");
    lines.push("\t\t\titem, ok := serialized.(map[string]interface{})");
    lines.push("\t\t\tif !ok {");
    lines.push("\t\t\t\tlosslessObject = false");
    lines.push("\t\t\t\tcontinue");
    lines.push("\t\t\t}");
    lines.push("\t\t\tcopy := make(map[string]interface{}, len(item))");
    lines.push("\t\t\tfor key, value := range item {");
    lines.push("\t\t\t\tcopy[key] = value");
    lines.push("\t\t\t}");
    lines.push('\t\t\tname, hasName := copy["name"].(string)');
    lines.push('\t\t\tif hasName && name == "" {');
    lines.push('\t\t\t\tdelete(copy, "name")');
    lines.push("\t\t\t\tarr[i] = copy");
    lines.push("\t\t\t\thasName = false");
    lines.push("\t\t\t}");
    lines.push('\t\t\tif !hasName || name == "" {');
    lines.push("\t\t\t\tlosslessObject = false");
    lines.push("\t\t\t\tcontinue");
    lines.push("\t\t\t}");
    lines.push("\t\t\tif _, duplicate := seenNames[name]; duplicate {");
    lines.push("\t\t\t\tlosslessObject = false");
    lines.push("\t\t\t\tcontinue");
    lines.push("\t\t\t}");
    lines.push("\t\t\tseenNames[name] = struct{}{}");
    lines.push('\t\t\tdelete(copy, "name")');
    if (helper.coercionProperty) {
      lines.push(
        `\t\t\tif (ctx == nil || ctx.UseShorthand) && len(copy) == 1 {`,
      );
      lines.push(
        `\t\t\t\tif shorthand, ok := copy[${goLiteral(helper.coercionProperty)}]; ok {`,
      );
      lines.push("\t\t\t\t\tobjectItems[name] = shorthand");
      lines.push("\t\t\t\t\tcontinue");
      lines.push("\t\t\t\t}");
      lines.push("\t\t\t}");
    }
    lines.push("\t\t\tobjectItems[name] = copy");
    lines.push("\t\t}");
    lines.push(
      "\t\tif losslessObject && (ctx == nil || ctx.CollectionFormat != CollectionFormatArray) {",
    );
    lines.push(`\t\t\tresult[${goLiteral(assign.targetName)}] = objectItems`);
    lines.push("\t\t} else {");
    lines.push(`\t\t\tresult[${goLiteral(assign.targetName)}] = arr`);
    lines.push("\t\t}");
  } else {
    lines.push(`\t\tresult[${goLiteral(assign.targetName)}] = arr`);
  }

  if (shouldOmitAbsentOnSave(assign, "go")) {
    lines.push("\t}");
  }
}

function emitSaveDict(
  assign: SaveAssignment,
  fieldName: string,
  polymorphicTypeNames: Set<string>,
  lines: string[],
): void {
  const valueType =
    assign.category.kind === "dict" ? assign.category.valueType : undefined;
  const serializesComplexValues = Boolean(
    valueType && valueType !== "unknown" && !GO_TYPE_MAP[valueType],
  );
  if (shouldOmitAbsentOnSave(assign, "go")) {
    lines.push(`\tif obj.${fieldName} != nil {`);
    emitGoDictSaveResult(
      assign.targetName,
      `obj.${fieldName}`,
      serializesComplexValues,
      polymorphicTypeNames.has(valueType ?? ""),
      lines,
      "\t\t",
    );
    lines.push("\t}");
  } else {
    emitGoDictSaveResult(
      assign.targetName,
      `obj.${fieldName}`,
      serializesComplexValues,
      polymorphicTypeNames.has(valueType ?? ""),
      lines,
      "\t",
    );
  }
}

function emitGoDictSaveResult(
  targetName: string,
  sourceExpr: string,
  serializesComplexValues: boolean | undefined,
  valuesArePolymorphic: boolean,
  lines: string[],
  indent: string,
): void {
  if (!serializesComplexValues) {
    lines.push(`${indent}result[${goLiteral(targetName)}] = ${sourceExpr}`);
    return;
  }
  lines.push(
    `${indent}items := make(map[string]interface{}, len(${sourceExpr}))`,
  );
  lines.push(`${indent}for key, item := range ${sourceExpr} {`);
  if (valuesArePolymorphic) {
    lines.push(
      `${indent}\tif savable, ok := item.(interface{ Save(*SaveContext) map[string]interface{} }); ok {`,
    );
    lines.push(`${indent}\t\titems[key] = savable.Save(ctx)`);
    lines.push(`${indent}\t} else {`);
    lines.push(`${indent}\t\titems[key] = item`);
    lines.push(`${indent}\t}`);
  } else {
    lines.push(`${indent}\titems[key] = item.Save(ctx)`);
  }
  lines.push(`${indent}}`);
  lines.push(`${indent}result[${goLiteral(targetName)}] = items`);
}

// ============================================================================
// ToWire method (provider-specific wire format)
// ============================================================================

function emitToWireMethod(type: TypeDecl, lines: string[]): void {
  const typeName = type.typeName.name;
  const wire = type.wire as WireDecl;
  if (wire.nested) {
    emitNestedToWireMethod(type, lines);
    return;
  }

  lines.push(`// ToWire converts to provider-specific wire format.`);
  lines.push(
    `func (obj *${typeName}) ToWire(provider string) map[string]interface{} {`,
  );
  lines.push(`\tdata := obj.Save(nil)`);
  lines.push(`\tresult := make(map[string]interface{})`);
  lines.push(`\twireMap := map[string]map[string]string{`);

  for (const mapping of wire.mappings) {
    const entries = Object.entries(mapping.wireNames)
      .map(
        ([provider, wireName]) =>
          `${goLiteral(provider)}: ${goLiteral(wireName)}`,
      )
      .join(", ");
    lines.push(`\t\t${goLiteral(assignmentWireKey(mapping))}: {${entries}},`);
  }

  lines.push(`\t}`);
  lines.push(`\tfor key, value := range data {`);
  lines.push(`\t\tif mapping, ok := wireMap[key]; ok {`);
  lines.push(`\t\t\tif wireName, ok := mapping[provider]; ok {`);
  lines.push(`\t\t\t\tresult[wireName] = value`);
  lines.push(`\t\t\t}`);
  lines.push(`\t\t}`);
  lines.push(`\t}`);
  lines.push(`\treturn result`);
  lines.push(`}`);
  lines.push(``);
}

function emitFromWireMethod(type: TypeDecl, lines: string[]): void {
  const typeName = type.typeName.name;
  const wire = type.wire as WireDecl;
  if (wire.nested) {
    emitNestedFromWireMethod(type, lines);
    return;
  }

  lines.push(
    `// ${typeName}FromWire loads a ${typeName} from a provider-specific wire payload.`,
  );
  lines.push(
    `func ${typeName}FromWire(provider string, data map[string]interface{}, ctx *LoadContext) (${typeName}, error) {`,
  );
  lines.push(`\twireMap := map[string]map[string]string{`);

  for (const mapping of wire.mappings) {
    const entries = Object.entries(mapping.wireNames)
      .map(
        ([provider, wireName]) =>
          `${goLiteral(provider)}: ${goLiteral(wireName)}`,
      )
      .join(", ");
    lines.push(`\t\t${goLiteral(assignmentWireKey(mapping))}: {${entries}},`);
  }

  lines.push(`\t}`);
  lines.push(`\tinverse := make(map[string]string)`);
  lines.push(`\tfor field, m := range wireMap {`);
  lines.push(`\t\tif wireName, ok := m[provider]; ok {`);
  lines.push(`\t\t\tinverse[wireName] = field`);
  lines.push(`\t\t}`);
  lines.push(`\t}`);
  lines.push(`\tcanonical := make(map[string]interface{})`);
  lines.push(`\tfor key, value := range data {`);
  lines.push(`\t\tif field, ok := inverse[key]; ok {`);
  lines.push(`\t\t\tcanonical[field] = value`);
  lines.push(`\t\t} else {`);
  lines.push(`\t\t\tcanonical[key] = value`);
  lines.push(`\t\t}`);
  lines.push(`\t}`);
  lines.push(`\treturn Load${typeName}(canonical, ctx)`);
  lines.push(`}`);
  lines.push(``);
}

// Nested wire paths: each provider entry is a slice of path segments. `ToWire`
// creates (and shares) intermediate objects; `FromWire` extracts each nested
// leaf, prunes containers the extraction emptied, and passes other keys through.

function goWirePathMap(wire: WireDecl, lines: string[]): void {
  lines.push(`\twireMap := map[string]map[string][]string{`);
  for (const mapping of wire.mappings) {
    const entries = wirePathEntries(mapping)
      .map(
        ([provider, path]) =>
          `${goLiteral(provider)}: {${path.map((segment) => goLiteral(segment)).join(", ")}}`,
      )
      .join(", ");
    lines.push(`\t\t${goLiteral(assignmentWireKey(mapping))}: {${entries}},`);
  }
  lines.push(`\t}`);
}

function emitNestedToWireMethod(type: TypeDecl, lines: string[]): void {
  const typeName = type.typeName.name;
  const wire = type.wire as WireDecl;

  lines.push(`// ToWire converts to provider-specific wire format.`);
  lines.push(
    `func (obj *${typeName}) ToWire(provider string) map[string]interface{} {`,
  );
  lines.push(`\tdata := obj.Save(nil)`);
  lines.push(`\tresult := make(map[string]interface{})`);
  goWirePathMap(wire, lines);
  lines.push(`\tfor key, value := range data {`);
  lines.push(`\t\tpath, ok := wireMap[key][provider]`);
  lines.push(`\t\tif !ok {`);
  lines.push(`\t\t\tcontinue`);
  lines.push(`\t\t}`);
  lines.push(`\t\ttarget := result`);
  lines.push(`\t\tfor _, segment := range path[:len(path)-1] {`);
  lines.push(`\t\t\tchild, ok := target[segment].(map[string]interface{})`);
  lines.push(`\t\t\tif !ok {`);
  lines.push(`\t\t\t\tchild = make(map[string]interface{})`);
  lines.push(`\t\t\t\ttarget[segment] = child`);
  lines.push(`\t\t\t}`);
  lines.push(`\t\t\ttarget = child`);
  lines.push(`\t\t}`);
  lines.push(`\t\ttarget[path[len(path)-1]] = value`);
  lines.push(`\t}`);
  lines.push(`\treturn result`);
  lines.push(`}`);
  lines.push(``);
}

function emitNestedFromWireMethod(type: TypeDecl, lines: string[]): void {
  const typeName = type.typeName.name;
  const wire = type.wire as WireDecl;

  lines.push(
    `// ${typeName}FromWire loads a ${typeName} from a provider-specific wire payload.`,
  );
  lines.push(
    `func ${typeName}FromWire(provider string, data map[string]interface{}, ctx *LoadContext) (${typeName}, error) {`,
  );
  goWirePathMap(wire, lines);
  lines.push(
    `\tvar take func(container map[string]interface{}, path []string) (interface{}, bool)`,
  );
  lines.push(
    `\ttake = func(container map[string]interface{}, path []string) (interface{}, bool) {`,
  );
  lines.push(`\t\tif len(path) == 1 {`);
  lines.push(`\t\t\tvalue, ok := container[path[0]]`);
  lines.push(`\t\t\tif ok {`);
  lines.push(`\t\t\t\tdelete(container, path[0])`);
  lines.push(`\t\t\t}`);
  lines.push(`\t\t\treturn value, ok`);
  lines.push(`\t\t}`);
  lines.push(`\t\tchild, ok := container[path[0]].(map[string]interface{})`);
  lines.push(`\t\tif !ok {`);
  lines.push(`\t\t\treturn nil, false`);
  lines.push(`\t\t}`);
  lines.push(`\t\tcopied := make(map[string]interface{}, len(child))`);
  lines.push(`\t\tfor k, v := range child {`);
  lines.push(`\t\t\tcopied[k] = v`);
  lines.push(`\t\t}`);
  lines.push(`\t\tvalue, found := take(copied, path[1:])`);
  lines.push(`\t\tif found {`);
  lines.push(`\t\t\tif len(copied) > 0 {`);
  lines.push(`\t\t\t\tcontainer[path[0]] = copied`);
  lines.push(`\t\t\t} else {`);
  lines.push(`\t\t\t\tdelete(container, path[0])`);
  lines.push(`\t\t\t}`);
  lines.push(`\t\t}`);
  lines.push(`\t\treturn value, found`);
  lines.push(`\t}`);
  lines.push(`\tremaining := make(map[string]interface{}, len(data))`);
  lines.push(`\tfor key, value := range data {`);
  lines.push(`\t\tremaining[key] = value`);
  lines.push(`\t}`);
  lines.push(`\textracted := make(map[string]interface{})`);
  lines.push(`\tinverse := make(map[string]string)`);
  lines.push(`\tfor field, m := range wireMap {`);
  lines.push(`\t\tpath, ok := m[provider]`);
  lines.push(`\t\tif !ok {`);
  lines.push(`\t\t\tcontinue`);
  lines.push(`\t\t}`);
  lines.push(`\t\tif len(path) == 1 {`);
  lines.push(`\t\t\tinverse[path[0]] = field`);
  lines.push(`\t\t\tcontinue`);
  lines.push(`\t\t}`);
  lines.push(`\t\tif value, found := take(remaining, path); found {`);
  lines.push(`\t\t\textracted[field] = value`);
  lines.push(`\t\t}`);
  lines.push(`\t}`);
  lines.push(`\tcanonical := make(map[string]interface{})`);
  lines.push(`\tfor key, value := range remaining {`);
  lines.push(`\t\tif field, ok := inverse[key]; ok {`);
  lines.push(`\t\t\tcanonical[field] = value`);
  lines.push(`\t\t} else {`);
  lines.push(`\t\t\tcanonical[key] = value`);
  lines.push(`\t\t}`);
  lines.push(`\t}`);
  lines.push(`\tfor field, value := range extracted {`);
  lines.push(`\t\tcanonical[field] = value`);
  lines.push(`\t}`);
  lines.push(`\treturn Load${typeName}(canonical, ctx)`);
  lines.push(`}`);
  lines.push(``);
}

// ============================================================================
// ToJSON / ToYAML methods
// ============================================================================

function emitToJSON(typeName: string, lines: string[]): void {
  lines.push(`// ToJSON serializes ${typeName} to JSON string`);
  lines.push(`func (obj *${typeName}) ToJSON() (string, error) {`);
  lines.push("\tctx := NewSaveContext()");
  lines.push("\tdata := obj.Save(ctx)");
  lines.push("\tbytes, err := json.Marshal(data)");
  lines.push("\tif err != nil {");
  lines.push('\t\treturn "", err');
  lines.push("\t}");
  lines.push("\treturn string(bytes), nil");
  lines.push("}");
  lines.push("");
}

function emitToYAML(typeName: string, lines: string[]): void {
  lines.push(`// ToYAML serializes ${typeName} to YAML string`);
  lines.push(`func (obj *${typeName}) ToYAML() (string, error) {`);
  lines.push("\tctx := NewSaveContext()");
  lines.push("\tdata := obj.Save(ctx)");
  lines.push("\treturn marshalYAMLDocument(data)");
  lines.push("}");
  lines.push("");
}

// ============================================================================
// FromJSON / FromYAML functions
// ============================================================================

function emitFromJSON(
  typeName: string,
  isPolymorphic: boolean,
  hasCoercions: boolean,
  lines: string[],
): void {
  lines.push(`// FromJSON creates ${typeName} from JSON string`);
  if (isPolymorphic) {
    lines.push(
      "// Returns interface{} because this is a polymorphic base type that can resolve to different child types",
    );
  }

  const returnType = isPolymorphic ? "interface{}" : typeName;
  const errorReturn = isPolymorphic ? "nil" : `${typeName}{}`;

  lines.push(
    `func ${typeName}FromJSON(jsonStr string) (${returnType}, error) {`,
  );
  lines.push(
    hasCoercions
      ? "\tvar data interface{}"
      : "\tvar data map[string]interface{}",
  );
  lines.push(
    "\tif err := json.Unmarshal([]byte(jsonStr), &data); err != nil {",
  );
  lines.push(`\t\treturn ${errorReturn}, err`);
  lines.push("\t}");
  lines.push("\tctx := NewLoadContext()");
  lines.push(`\treturn Load${typeName}(data, ctx)`);
  lines.push("}");
  lines.push("");
}

function emitFromYAML(
  typeName: string,
  isPolymorphic: boolean,
  hasCoercions: boolean,
  lines: string[],
): void {
  lines.push(`// FromYAML creates ${typeName} from YAML string`);
  if (isPolymorphic) {
    lines.push(
      "// Returns interface{} because this is a polymorphic base type that can resolve to different child types",
    );
  }

  const returnType = isPolymorphic ? "interface{}" : typeName;
  const errorReturn = isPolymorphic ? "nil" : `${typeName}{}`;

  lines.push(
    `func ${typeName}FromYAML(yamlStr string) (${returnType}, error) {`,
  );
  lines.push(
    hasCoercions
      ? "\tvar data interface{}"
      : "\tvar data map[string]interface{}",
  );
  lines.push(
    "\tif err := yaml.Unmarshal([]byte(yamlStr), &data); err != nil {",
  );
  lines.push(`\t\treturn ${errorReturn}, err`);
  lines.push("\t}");
  lines.push("\tctx := NewLoadContext()");
  lines.push(`\treturn Load${typeName}(data, ctx)`);
  lines.push("}");
  lines.push("");
}

// ============================================================================
// Type helpers
// ============================================================================

function getGoFieldType(
  field: FieldDecl,
  polymorphicTypeNames: Set<string>,
): string {
  const { category, isOptional, enumName } = field;
  const lowering = resolveFieldLowering(
    field,
    loweringCapabilitiesForTarget("go", polymorphicTypeNames),
  );
  // Named enum — use enum type alias
  if (enumName) {
    return isOptional ? `*${enumName}` : enumName;
  }
  switch (category.kind) {
    case "scalar": {
      const goType = GO_TYPE_MAP[category.scalarType] || "interface{}";
      if (goType === "interface{}") {
        return isOptional ? "*interface{}" : "interface{}";
      }
      return isOptional ? `*${goType}` : goType;
    }
    case "complex": {
      if (lowering.storage === "value-backed") {
        // Polymorphic complex: always interface{} (no pointer even for optional)
        return "interface{}";
      }
      return isOptional ? `*${category.typeName}` : category.typeName;
    }
    case "collection_scalar": {
      const goType = GO_TYPE_MAP[category.scalarType] || "interface{}";
      return `[]${goType}`;
    }
    case "collection_complex": {
      if (lowering.collectionElementStorage === "value-backed") {
        return "[]interface{}";
      }
      return `[]${category.typeName}`;
    }
    case "dict":
      return getGoDictFieldType(category.valueType, polymorphicTypeNames);
  }
}

function getGoDictFieldType(
  valueType: string | undefined,
  polymorphicTypeNames: Set<string>,
): string {
  if (!valueType || valueType === "unknown") return "map[string]interface{}";
  const mapped = GO_TYPE_MAP[valueType];
  if (mapped) return `map[string]${mapped}`;
  return polymorphicTypeNames.has(valueType)
    ? "map[string]interface{}"
    : `map[string]${valueType}`;
}

function getStructTag(
  fieldName: string,
  preserveOptionalAbsence: boolean,
): string {
  const jsonTag = preserveOptionalAbsence
    ? `${fieldName},omitempty`
    : fieldName;
  const yamlTag = preserveOptionalAbsence
    ? `${fieldName},omitempty`
    : fieldName;
  return `\`json:"${jsonTag}" yaml:"${yamlTag}"\``;
}

// ============================================================================
// Factory functions
// ============================================================================

/** Emit a package-level factory function that creates a pre-populated struct. */
function emitFactoryFunction(
  typeName: string,
  factory: FactoryDecl,
  visitor: ExprVisitor,
  lines: string[],
): void {
  const funcName = getGoFactoryName(factory.name, typeName);
  const params = Object.entries(factory.params)
    .map(([pName, pType]) => `${pName} ${goFactoryParamType(pType)}`)
    .join(", ");

  lines.push(`// ${funcName} creates a ${typeName} with preset field values.`);
  lines.push(`func ${funcName}(${params}) ${typeName} {`);
  lines.push(`\treturn ${visitor.visitExpr(factory.body)}`);
  lines.push("}");
  lines.push("");
}

/** Map factory name to an exported Go function name, prefixed with the type for disambiguation. */
function getGoFactoryName(factoryName: string, typeName: string): string {
  // Go factories are package-level functions, so prefix with type name to avoid collisions.
  // e.g., Message.user → NewUserMessage, GuardrailResult.allow → NewAllowGuardrailResult
  const capitalizedFactory =
    factoryName.charAt(0).toUpperCase() + factoryName.slice(1);
  return `New${capitalizedFactory}${typeName}`;
}

/** Map IR type strings to Go parameter types. */
function goFactoryParamType(typeStr: string): string {
  switch (typeStr) {
    case "string":
      return "string";
    case "boolean":
      return "bool";
    case "int32":
      return "int32";
    case "int8":
    case "int16":
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
      return typeStr;
    case "int64":
    case "safeint":
    case "integer":
      return "int64";
    case "float32":
      return "float32";
    case "float64":
    case "float":
      return "float64";
    case "unknown":
    case "any":
      return "interface{}";
    default:
      return typeStr;
  }
}

// ============================================================================
// Method stubs
// ============================================================================

/** Emit Go interface + comment stubs for @method-decorated helpers. */
function emitMethodStubs(
  typeName: string,
  methods: MethodStubDecl[],
  lines: string[],
): void {
  // Emit an interface that the user implements in a separate file.
  const interfaceName = `${typeName}Helpers`;
  lines.push(`// ${interfaceName} defines helper methods for ${typeName}.`);
  lines.push(
    `// Implement these in a separate file (e.g., ${typeName.toLowerCase()}_helpers.go).`,
  );
  lines.push(`type ${interfaceName} interface {`);
  for (const method of methods) {
    if (method.description) {
      lines.push(`\t// ${toPascalCase(method.name)} — ${method.description}`);
    }
    const params = Object.entries(method.params).map(
      ([pName, pType]) => `${pName} ${protocolGoType(pType)}`,
    );
    if (method.runtimeCancellable) {
      params.unshift("ctx context.Context");
    }
    const ret = goMethodReturnType(method.returns);
    lines.push(
      `\t${toPascalCase(method.name)}(${params.join(", ")})${ret ? ` ${ret}` : ""}`,
    );
  }
  lines.push("}");
  lines.push("");
}

function goMethodReturnType(returns: string): string {
  if (returns === "void") return "";
  return GO_TYPE_MAP[returns] || returns;
}

// ============================================================================
// Protocol interface emission
// ============================================================================

/** Split `A | B` on top-level bars only, so `Record<A | null>` stays one arm. */
function splitTopLevelUnion(typeStr: string): string[] {
  const arms: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < typeStr.length; i++) {
    const ch = typeStr[i];
    if (ch === "<" || ch === "(") depth++;
    else if (ch === ">" || ch === ")") depth--;
    else if (ch === "|" && depth === 0) {
      arms.push(typeStr.slice(start, i).trim());
      start = i + 1;
    }
  }
  arms.push(typeStr.slice(start).trim());
  return arms;
}

/** Map a protocol type string to a Go type. */
export function protocolGoType(
  typeStr: string,
  modelQualifier?: string,
): string {
  // Go has no union types. `X | null` is an optional X; any other union (e.g. an HTTP op's
  // `Created | Error` response) widens to interface{}, as polymorphic results already do.
  const arms = splitTopLevelUnion(typeStr);
  if (arms.length > 1) {
    const nonNull = arms.filter((arm) => arm !== "null");
    if (nonNull.length === 1) {
      return `*${protocolGoType(nonNull[0], modelQualifier)}`;
    }
    return "interface{}";
  }
  // Handle nullable types
  if (typeStr.endsWith("?")) {
    const inner = typeStr.slice(0, -1);
    return `*${protocolGoType(inner, modelQualifier)}`;
  }
  // Handle array types
  if (typeStr.endsWith("[]")) {
    const inner = typeStr.slice(0, -2);
    return `[]${protocolGoType(inner, modelQualifier)}`;
  }
  if (typeStr === "Record<unknown>" || typeStr === "dictionary")
    return "map[string]interface{}";
  if (typeStr === "unknown" || typeStr === "any") return "interface{}";
  if (typeStr === "void") return "";
  const mapped = GO_TYPE_MAP[typeStr];
  if (mapped) return mapped;
  // A bare model/enum name resolves in the MODEL package. When the caller renders
  // the reference from ANOTHER package (e.g. the vectorbridge package), prefix it
  // with the model import alias so `Message` becomes `fixtures.Message`. Within
  // the model package itself the qualifier is omitted and output is unchanged.
  return modelQualifier ? `${modelQualifier}.${typeStr}` : typeStr;
}

function goProtocolReturn(method: MethodStubDecl): string {
  const ret = protocolGoType(method.returns);
  if (method.sync && method.optional) {
    return ret ? ` ${ret}` : "";
  }
  if (method.sync) {
    return ret ? ` (${ret}, error)` : " error";
  }
  return ret ? ` (${ret}, error)` : " error";
}

/**
 * Emit a Go interface for a protocol type.
 */
function emitProtocolInterface(type: TypeDecl, lines: string[]): void {
  const name = type.typeName.name;

  if (type.description) {
    emitDescriptionComment(name, type.description, lines);
  }
  lines.push(`type ${name} interface {`);

  for (const method of type.methods) {
    if (method.description) {
      lines.push(`\t// ${toPascalCase(method.name)} — ${method.description}`);
    }
    const params = Object.entries(method.params).map(
      ([pName, pType]) => `${pName} ${protocolGoType(pType)}`,
    );
    if (method.runtimeCancellable) {
      params.unshift("ctx context.Context");
    }
    lines.push(
      `\t${toPascalCase(method.name)}(${params.join(", ")})${goProtocolReturn(method)}`,
    );
  }

  lines.push("}");
  lines.push("");
}
