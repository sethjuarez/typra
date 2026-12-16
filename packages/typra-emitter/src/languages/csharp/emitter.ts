/**
 * C# code emitter — Declaration IR → C# source code.
 *
 * Replaces `file.cs.njk` Nunjucks template with a typed TypeScript function
 * that walks the TypeDecl tree and produces a complete C# class file.
 *
 * Each TypeDecl becomes one C# file (one class per file).
 * Polymorphic types use abstract class + child : Base inheritance.
 *
 * Structural blocks emitted (in order):
 *   1. Copyright + using directives
 *   2. Namespace
 *   3. XML doc comment
 *   4. Class declaration
 *   5. ShorthandProperty
 *   6. Constructor
 *   7. Properties
 *   8. #region Load Methods
 *   9. #region Save Methods
 *  10. #region Factory Methods (if any)
 *  11. #region Helpers (if any)
 */

import {
  TypeDecl,
  FieldDecl,
  EnumDef,
  LoadAssignment,
  SaveAssignment,
  CollectionHelperDecl,
  PolymorphicDispatchDecl,
  FactoryDecl,
  CoercionDecl,
  CoercionAssignment,
  PropertyCategory,
  MethodStubDecl,
  WireDecl,
  wirePathEntries,
  isClosedPolymorphicDispatch,
  assignmentWireKey,
  discriminatorWireKey,
} from "../../ir/declarations.js";
import {
  isRequiredNullable,
  shouldGuardMissingRequiredField,
  shouldMaterializeCollectionDefault,
  shouldOmitAbsentOnSave,
  shouldRejectAbsentNullableKey,
} from "../../ir/field-emission-policy.js";
import {
  orderedEntryShorthandCases,
  isIntegralScalar,
  isFractionalScalar,
  isStringEncodedScalar,
  isBooleanScalar,
} from "../../ir/scalar-kinds.js";
import { ExprVisitor, toPascalCase } from "../../ir/visitor.js";
import { flattenInheritance } from "../../ir/inheritance.js";
import { csharpEnumMemberNames, csharpIdentifier } from "./identifiers.js";

// ============================================================================
// Type maps
// ============================================================================

const CSHARP_TYPE_MAP: Record<string, string> = {
  string: "string",
  number: "double",
  boolean: "bool",
  int8: "sbyte",
  int16: "short",
  int32: "int",
  int64: "long",
  safeint: "long",
  uint8: "byte",
  uint16: "ushort",
  uint32: "uint",
  uint64: "ulong",
  float: "double",
  float32: "float",
  float64: "double",
  numeric: "double",
  integer: "int",
  object: "object",
  unknown: "object",
  any: "object",
  dictionary: "IDictionary<string, object?>",
  array: "IList<object>",
};

const CONVERT_MAP: Record<string, string> = {
  bool: "Boolean",
  sbyte: "SByte",
  short: "Int16",
  int: "Int32",
  long: "Int64",
  byte: "Byte",
  ushort: "UInt16",
  uint: "UInt32",
  ulong: "UInt64",
  float: "Single",
  double: "Double",
};

const NON_NULLABLE_VALUE_TYPES = new Set([
  "bool",
  "sbyte",
  "short",
  "int",
  "long",
  "byte",
  "ushort",
  "uint",
  "ulong",
  "float",
  "double",
]);

/**
 * True when a TypeSpec scalar maps to C#'s 32-bit `float` (System.Single).
 *
 * Generated test literals must carry an `f` suffix for these and none for
 * 64-bit fields: `0.9f` widens to 0.8999999761581421 as a double, so an
 * unsuffixed literal compared against a `float?` — or a suffixed one compared
 * against a `double?` — fails on precision alone.
 */
export function isCSharpSinglePrecision(scalarType: string): boolean {
  return CSHARP_TYPE_MAP[scalarType] === "float";
}

/**
 * C# type of a sized/unsigned integer scalar whose test literal needs an explicit cast.
 *
 * An `int`/`long` literal does not infer against `byte?`/`ulong?` etc. in
 * `Assert.Equal<T>`, so the literal is cast to the property type.
 */
export function csharpNarrowIntegerType(scalarType: string): string | null {
  const csType = CSHARP_TYPE_MAP[scalarType];
  return csType &&
    ["sbyte", "short", "byte", "ushort", "uint", "ulong"].includes(csType)
    ? csType
    : null;
}

function csharpString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function renderCSharpAliasSwitchArms(
  parseAliases: Record<string, string[]>,
): string {
  const arms: string[] = [];
  for (const [canonical, aliases] of Object.entries(parseAliases)) {
    for (const alias of aliases) {
      arms.push(`${csharpString(alias)} => ${csharpString(canonical)}, `);
    }
  }
  return arms.join("");
}

// ============================================================================
// Main entry point
// ============================================================================

/**
 * Emit a complete C# class file for a single TypeDecl.
 */
export function emitCSharpClass(
  type: TypeDecl,
  namespace: string,
  visitor: ExprVisitor,
  allTypes: TypeDecl[],
  findType: (name: string) => TypeDecl | undefined,
): string {
  const lines: string[] = [];
  const inheritedType = flattenInheritance([type], allTypes)[0];
  const loadType =
    inheritedType === type ? type : { ...type, load: inheritedType.load };

  // Protocol types → emit as interface
  if (type.isProtocol) {
    return emitCSharpInterface(type, namespace, lines);
  }

  // Header
  emitHeader(lines, namespace);

  // Class doc comment
  emitXmlDocComment(type.description, "    ", lines);

  // Class declaration
  emitClassDeclaration(type, lines);

  // ShorthandProperty
  emitShorthandProperty(type, lines);

  // Constructor
  emitConstructor(type, lines);

  // Properties
  emitProperties(type, allTypes, findType, lines);

  // Serialization surface (load/save regions) is opt-in: emitted only when the
  // type is in the serialization closure of a `@serializable` root.
  if (type.serialized) {
    // Load region
    emitLoadRegion(loadType, allTypes, findType, lines);

    // Save region
    emitSaveRegion(type, allTypes, findType, lines);
  }

  // Factory methods
  if (type.factories.length > 0) {
    emitFactoryRegion(type, visitor, lines);
  }

  // Helper stubs
  if (type.methods.length > 0) {
    emitHelperRegion(type, lines);
  }

  // Close class
  lines.push("}");

  if (type.serialized && needsUnknownCarrier(type)) {
    emitUnknownCarrier(type, lines);
  }

  // Emit I<Name>Helpers interface after the class
  if (type.methods.length > 0) {
    emitHelperInterface(type, lines);
  }

  lines.push("");

  return lines.join("\n");
}

/**
 * Emit a C# enum file for a named string-literal type.
 * Uses JsonStringEnumConverter for JSON serialization.
 */
export function emitCSharpEnum(enumDef: EnumDef, namespace: string): string {
  const lines: string[] = [];

  // Header
  lines.push("// <auto-generated/>");
  lines.push("// Code generated by Typra emitter; DO NOT EDIT.");
  lines.push("#nullable enable");
  lines.push("");
  lines.push("using System;");
  lines.push("using System.Text.Json.Serialization;");
  lines.push("");
  lines.push(`namespace ${namespace};`);
  lines.push("");

  // Use string converter for JSON round-tripping
  const csEnumName = toPascalCase(enumDef.name);
  const memberNames = csharpEnumMemberNames(enumDef.values);
  lines.push("[JsonConverter(typeof(JsonStringEnumConverter))]");
  lines.push(`public enum ${csEnumName}`);
  lines.push("{");

  for (const value of enumDef.values) {
    const memberName = memberNames.get(value)!;
    // Add EnumMember attribute if the wire value doesn't match the member name exactly
    lines.push(`    [JsonPropertyName(${csharpString(value)})]`);
    lines.push(`    ${memberName},`);
    lines.push("");
  }

  lines.push("}");
  lines.push("");
  lines.push(`public static class ${csEnumName}Parser`);
  lines.push("{");
  lines.push(`    public static ${csEnumName} Parse(string value)`);
  lines.push("    {");
  lines.push("        return value switch");
  lines.push("        {");
  for (const value of enumDef.values) {
    lines.push(
      `            ${csharpString(value)} => ${csEnumName}.${memberNames.get(value)},`,
    );
  }
  for (const [canonical, aliases] of Object.entries(enumDef.parseAliases)) {
    for (const alias of aliases) {
      lines.push(
        `            ${csharpString(alias)} => ${csEnumName}.${memberNames.get(canonical)},`,
      );
    }
  }
  lines.push(`            _ => Enum.Parse<${csEnumName}>(value, true),`);
  lines.push("        };");
  lines.push("    }");
  lines.push("");
  lines.push(`    public static string ToValue(${csEnumName} value)`);
  lines.push("    {");
  lines.push("        return value switch");
  lines.push("        {");
  for (const value of enumDef.values) {
    lines.push(
      `            ${csEnumName}.${memberNames.get(value)} => ${csharpString(value)},`,
    );
  }
  lines.push("            _ => value.ToString().ToLowerInvariant(),");
  lines.push("        };");
  lines.push("    }");
  lines.push("}");
  lines.push("");

  return lines.join("\n");
}

// ============================================================================
// Protocol interface emission
// ============================================================================

/** Map a protocol type string to a C# type. */
export function protocolCSharpType(typeStr: string): string {
  // Handle array types
  if (typeStr.endsWith("[]")) {
    const inner = typeStr.slice(0, -2);
    return `List<${protocolCSharpType(inner)}>`;
  }
  if (typeStr === "Record<unknown>" || typeStr === "dictionary")
    return "Dictionary<string, object?>";
  if (typeStr === "unknown" || typeStr === "any") return "object";
  if (typeStr === "void") return "void";
  // Handle nullable types (e.g., "string?")
  if (typeStr.endsWith("?")) {
    const inner = typeStr.slice(0, -1);
    return `${protocolCSharpType(inner)}?`;
  }
  return CSHARP_TYPE_MAP[typeStr] || typeStr;
}

function renderProtocolParameters(
  params: Record<string, string>,
  runtimeCancellable: boolean | undefined,
): string {
  return Object.entries(params)
    .map(
      ([name, typeName]) =>
        `${protocolCSharpType(typeName)} ${csharpIdentifier(name)}`,
    )
    .concat(
      runtimeCancellable
        ? ["CancellationToken cancellationToken = default"]
        : [],
    )
    .join(", ");
}

/**
 * Emit a C# interface for a protocol type.
 */
function emitCSharpInterface(
  type: TypeDecl,
  namespace: string,
  lines: string[],
): string {
  const name = type.typeName.name;

  // Header (simplified — no YAML/JSON imports needed for interfaces)
  lines.push("// Copyright (c) Microsoft. All rights reserved.");
  lines.push("#nullable enable");
  lines.push("");
  lines.push("using System.Threading;");
  lines.push("using System.Threading.Tasks;");
  lines.push("");
  lines.push("#pragma warning disable IDE0130");
  lines.push(`namespace ${namespace};`);
  lines.push("#pragma warning restore IDE0130");
  lines.push("");

  // XML doc
  if (type.description) {
    emitXmlDocComment(type.description, "    ", lines);
  }
  lines.push(`    public interface I${name}`);
  lines.push("    {");

  for (const method of type.methods) {
    if (method.description) {
      emitXmlDocComment(method.description, "        ", lines);
    }
    const params = renderProtocolParameters(
      method.params,
      method.runtimeCancellable,
    );
    const ret = protocolCSharpType(method.returns);

    if (method.sync) {
      // Synchronous method
      if (method.optional) {
        // Return type already includes nullability — provide default body
        lines.push(
          ret === "void"
            ? `        void ${toPascalCase(method.name)}(${params}) { }`
            : `        ${ret} ${toPascalCase(method.name)}(${params}) => default!;`,
        );
      } else {
        lines.push(`        ${ret} ${toPascalCase(method.name)}(${params});`);
      }
    } else {
      // Async method
      if (method.optional) {
        if (ret === "void") {
          lines.push(
            `        Task ${toPascalCase(method.name)}Async(${params}) => Task.CompletedTask;`,
          );
        } else {
          lines.push(
            `        Task<${ret}> ${toPascalCase(method.name)}Async(${params}) => Task.FromResult<${ret}>(default!);`,
          );
        }
      } else {
        lines.push(
          ret === "void"
            ? `        Task ${toPascalCase(method.name)}Async(${params});`
            : `        Task<${ret}> ${toPascalCase(method.name)}Async(${params});`,
        );
      }
    }
  }

  lines.push("    }");
  lines.push("");

  return lines.join("\n");
}

// ============================================================================
// Header & namespace
// ============================================================================

function emitHeader(lines: string[], namespace: string): void {
  lines.push("// Copyright (c) Microsoft. All rights reserved.");
  lines.push("#nullable enable");
  lines.push("");
  lines.push("using System.Linq;");
  lines.push("using System.Text.Json;");
  lines.push("using System.Threading;");
  lines.push("using YamlDotNet.Serialization;");
  lines.push("");
  lines.push("#pragma warning disable IDE0130");
  lines.push(`namespace ${namespace};`);
  lines.push("#pragma warning restore IDE0130");
  lines.push("");
}

// ============================================================================
// XML doc comment
// ============================================================================

function emitXmlDocComment(
  description: string,
  indent: string,
  lines: string[],
): void {
  lines.push(`${indent}/// <summary>`);
  // Split multi-line descriptions into separate /// lines
  const descLines = description
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (let i = 0; i < descLines.length; i++) {
    lines.push(`${indent}/// ${descLines[i]}`);
    // Add empty /// line between paragraphs (if multiple lines and not the last)
    if (descLines.length > 1 && i < descLines.length - 1) {
      lines.push(`${indent}///`);
    }
  }
  lines.push(`${indent}/// </summary>`);
}

// ============================================================================
// Class declaration
// ============================================================================

function emitClassDeclaration(type: TypeDecl, lines: string[]): void {
  const abstract_ = type.isAbstract ? "abstract " : "";
  const bases: string[] = [];
  if (type.base) bases.push(type.base.name);
  if (type.methods.length > 0) bases.push(`I${type.typeName.name}Helpers`);
  const baseSuffix = bases.length > 0 ? ` : ${bases.join(", ")}` : "";
  lines.push(
    `public ${abstract_}partial class ${type.typeName.name}${baseSuffix}`,
  );
  lines.push("{");
}

// ============================================================================
// ShorthandProperty
// ============================================================================

function emitShorthandProperty(type: TypeDecl, lines: string[]): void {
  const new_ = type.base ? "new " : "";
  const value = type.coercionProperty
    ? csStringLiteral(type.coercionProperty)
    : "null";
  lines.push("    /// <summary>");
  lines.push("    /// The shorthand property name for this type, if any.");
  lines.push("    /// </summary>");
  lines.push(`    public ${new_}static string? ShorthandProperty => ${value};`);
  lines.push("");
}

// ============================================================================
// Constructor
// ============================================================================

function emitConstructor(type: TypeDecl, lines: string[]): void {
  const access = type.isAbstract ? "protected" : "public";
  lines.push("    /// <summary>");
  lines.push(
    `    /// Initializes a new instance of <see cref="${type.typeName.name}"/>.`,
  );
  lines.push("    /// </summary>");
  lines.push("#pragma warning disable CS8618");
  lines.push(`    ${access} ${type.typeName.name}()`);
  lines.push("    {");
  lines.push("    }");
  lines.push("#pragma warning restore CS8618");
  lines.push("");
}

// ============================================================================
// Properties
// ============================================================================

function emitProperties(
  type: TypeDecl,
  allTypes: TypeDecl[],
  findType: (name: string) => TypeDecl | undefined,
  lines: string[],
): void {
  for (const field of type.fields) {
    const modifier = getPropertyModifier(field, type, allTypes, findType);
    const csType = getCSharpType(
      field.category,
      field.isOptional,
      field.enumName,
      field.isOpenEnum,
    );
    const propName = toPascalCase(field.name);
    const default_ = getPropertyDefault(field);

    emitXmlDocComment(field.description || propName, "    ", lines);
    lines.push(
      `    public ${modifier}${csType} ${propName} { get; set; }${default_}`,
    );
    lines.push("");
  }
  if (absorbsUnknownValues(type.polymorphicDispatch)) {
    // `protected` rather than `private`: an abstract base's unknown-value carrier is a
    // separate subclass and has to populate these.
    lines.push("    protected Dictionary<string, object?> _raw = new();");
    lines.push("");
    lines.push("    protected static object? CloneRawValue(object? value)");
    lines.push("    {");
    lines.push("        if (value is IDictionary<string, object?> dictionary)");
    lines.push("        {");
    lines.push(
      "            return dictionary.ToDictionary(item => item.Key, item => CloneRawValue(item.Value));",
    );
    lines.push("        }");
    lines.push(
      "        if (value is System.Collections.IEnumerable items && value is not string)",
    );
    lines.push("        {");
    lines.push("            var result = new List<object?>();");
    lines.push("            foreach (var item in items)");
    lines.push("            {");
    lines.push("                result.Add(CloneRawValue(item));");
    lines.push("            }");
    lines.push("            return result;");
    lines.push("        }");
    lines.push("        return value;");
    lines.push("    }");
    lines.push("");
  }
  if (type.additionalProperties) {
    if (!type.additionalProperties.inherited) {
      emitXmlDocComment(
        "Undeclared fields captured on load and written back on save (unknown-field passthrough).",
        "    ",
        lines,
      );
      lines.push(
        "    public Dictionary<string, object?> AdditionalProperties { get; set; } = new();",
      );
      lines.push("");
    }
    const keys = [...new Set(type.additionalProperties.knownWireKeys)];
    const modifier = type.additionalProperties.inherited
      ? "override"
      : "virtual";
    lines.push(
      `    protected ${modifier} bool IsKnownWireKey(string key) => ${
        keys.length === 0
          ? "false"
          : `key is ${keys.map((key) => csStringLiteral(key)).join(" or ")}`
      };`,
    );
    lines.push("");
  }
  lines.push("");
}

function getPropertyModifier(
  field: FieldDecl,
  type: TypeDecl,
  allTypes: TypeDecl[],
  findType: (name: string) => TypeDecl | undefined,
): string {
  // Check if any child type has a field with same name → virtual
  if (type.polymorphicDispatch || type.isAbstract) {
    const childHasSameField = allTypes.some(
      (t) =>
        t.base?.name === type.typeName.name &&
        t.fields.some((f) => f.name === field.name),
    );
    if (childHasSameField) return "virtual ";
  }

  // Check if parent has same field → override
  if (type.base) {
    const parent = findType(type.base.name);
    if (parent?.fields.some((f) => f.name === field.name)) {
      return "override ";
    }
  }

  return "";
}

function getCSharpType(
  category: PropertyCategory,
  isOptional: boolean,
  enumName?: string | null,
  isOpenEnum?: boolean,
): string {
  // Named enum field — use the PascalCase enum type name (except open enums which stay as string)
  if (enumName && !isOpenEnum) {
    const csName = toPascalCase(enumName);
    return isOptional ? `${csName}?` : csName;
  }
  let baseType: string;
  switch (category.kind) {
    case "scalar":
      baseType = CSHARP_TYPE_MAP[category.scalarType] || "object";
      break;
    case "complex":
      baseType = category.typeName;
      break;
    case "collection_scalar": {
      const inner = CSHARP_TYPE_MAP[category.scalarType] || "object";
      baseType = `IList<${inner}>`;
      break;
    }
    case "collection_complex":
      baseType = `IList<${category.typeName}>`;
      break;
    case "dict":
      baseType = `IDictionary<string, ${getCSharpDictionaryValueType(category)}>`;
      break;
  }
  return isOptional ? `${baseType}?` : baseType;
}

function getPropertyDefault(field: FieldDecl): string {
  if (field.isOptional) {
    if (shouldMaterializeCollectionDefault(field)) {
      return " = [];";
    }
    return "";
  }

  // Enum fields use EnumName.MemberName syntax (skip open enums — they use string)
  if (field.enumName && !field.isOpenEnum && field.allowedValues.length > 0) {
    const csEnumName = toPascalCase(field.enumName);
    const dv =
      typeof field.defaultValue === "string" && field.defaultValue !== "*"
        ? field.defaultValue
        : field.allowedValues[0];
    const memberName = csharpEnumMemberNames(field.allowedValues).get(dv);
    return ` = ${csEnumName}.${memberName};`;
  }

  const cat = field.category;
  switch (cat.kind) {
    case "collection_scalar":
    case "collection_complex":
      return " = [];";
    case "dict":
      return ` = new Dictionary<string, ${getCSharpDictionaryValueType(cat)}>();`;
    case "scalar": {
      const csType = CSHARP_TYPE_MAP[cat.scalarType] || "object";
      if (csType === "string") {
        if (field.defaultValue && field.defaultValue !== "*") {
          return ` = "${field.defaultValue}";`;
        }

        return " = string.Empty;";
      }
      if (csType === "bool") {
        return field.defaultValue != null
          ? ` = ${field.defaultValue};`
          : " = false;";
      }
      if (csType === "object") {
        return " = new object();";
      }
      // number types: only emit default if there is one
      if (field.defaultValue != null) {
        return ` = ${csNumericLiteral(field.defaultValue, csType)};`;
      }
      return "";
    }
    case "complex":
      return "";
  }
}

/**
 * C# types an unsuffixed real literal as `double`, which cannot narrow implicitly into a
 * `float`, and an integer literal past `ulong` does not compile at all, so floating
 * literals carry an explicit `F`/`D` suffix; `-0` keeps its sign.
 */
export function csNumericLiteral(value: unknown, csType: string): string {
  const text = String(value);
  if (typeof value !== "number") return text;
  if (csType !== "float" && csType !== "double") return text;
  const real = Object.is(value, -0) ? "-0" : text;
  if (csType === "float") return `${real}F`;
  return /[.eE]/.test(real) ? real : `${real}D`;
}

/** C# type for a TypeSpec scalar, or `undefined` when the name is not a scalar. */
export function csharpScalarType(scalarType: string): string | undefined {
  return Object.hasOwn(CSHARP_TYPE_MAP, scalarType)
    ? CSHARP_TYPE_MAP[scalarType]
    : undefined;
}

function getCSharpDictionaryValueType(
  category: Extract<PropertyCategory, { kind: "dict" }>,
): string {
  if (!category.valueType || category.valueType === "unknown") return "object?";
  return CSHARP_TYPE_MAP[category.valueType] || category.valueType;
}

// ============================================================================
// Load region
// ============================================================================

function emitLoadRegion(
  type: TypeDecl,
  allTypes: TypeDecl[],
  findType: (name: string) => TypeDecl | undefined,
  lines: string[],
): void {
  lines.push("");
  lines.push("    #region Load Methods");
  lines.push("");

  // Main Load method
  emitLoadMethod(type, allTypes, findType, lines);

  // Collection load helpers
  for (const helper of type.collectionHelpers) {
    emitCollectionLoadHelper(helper, findType, lines);
  }

  // Polymorphic dispatch (LoadKind)
  if (type.polymorphicDispatch) {
    emitLoadKind(type, lines);
  }

  lines.push("");
  lines.push("    #endregion");
  lines.push("");
}

function emitLoadMethod(
  type: TypeDecl,
  allTypes: TypeDecl[],
  findType: (name: string) => TypeDecl | undefined,
  lines: string[],
): void {
  const typeName = type.typeName.name;
  const new_ = type.base ? "new " : "";
  const hasCoercions = type.load.coercions.length > 0 || type.coercionProperty;

  lines.push("    /// <summary>");
  lines.push(`    /// Load a ${typeName} instance from a dictionary.`);
  lines.push("    /// </summary>");
  lines.push(
    '    /// <param name="data">The dictionary containing the data.</param>',
  );
  lines.push(
    '    /// <param name="context">Optional context with pre/post processing callbacks.</param>',
  );
  lines.push(`    /// <returns>The loaded ${typeName} instance.</returns>`);
  lines.push(
    `    public ${new_}static ${typeName} Load(Dictionary<string, object?> data, LoadContext? context = null)`,
  );
  lines.push("    {");
  lines.push("        context ??= new LoadContext();");

  // ProcessInput
  lines.push("        if (context is not null)");
  lines.push("        {");
  lines.push("            data = context.ProcessInput(data);");
  lines.push("        }");
  lines.push("");

  // Note about alternate representations
  if (hasCoercions) {
    lines.push(
      "        // Note: Alternate (shorthand) representations are handled by the converter",
    );
  }

  lines.push("");

  for (const assign of type.load.assignments) {
    const field = type.fields.find(
      (candidate) => candidate.name === assign.fieldName,
    );
    if (shouldRejectAbsentNullableKey(assign)) {
      // Required nullable (#339): the key must be present; an explicit null is accepted.
      lines.push(
        `        if (!data.ContainsKey(${csStringLiteral(assign.sourceName)}))`,
      );
      lines.push("        {");
      lines.push(
        `            throw new ArgumentException(context!.At(${csStringLiteral(assign.sourceName)}).Path + ": missing required field");`,
      );
      lines.push("        }");
      lines.push("");
      continue;
    }
    if (!shouldGuardMissingRequiredField(field)) continue;
    lines.push(
      `        if (!data.TryGetValue(${csStringLiteral(assign.sourceName)}, out var required${toPascalCase(assign.fieldName)}Value) || required${toPascalCase(assign.fieldName)}Value is null)`,
    );
    lines.push("        {");
    lines.push(
      `            throw new ArgumentException(context!.At(${csStringLiteral(assign.sourceName)}).Path + ": missing required field");`,
    );
    lines.push("        }");
    lines.push("");
  }

  // Instance creation: polymorphic dispatch or direct
  if (type.polymorphicDispatch) {
    lines.push(`        // Load polymorphic ${typeName} instance`);
    lines.push("        var instance = LoadKind(data, context);");
  } else {
    lines.push("        // Create new instance");
    lines.push(`        var instance = new ${typeName}();`);
  }

  lines.push("");
  lines.push("");

  // Per-field assignments
  for (const assign of type.load.assignments) {
    emitLoadAssignment(assign, findType, lines);
  }
  if (type.polymorphicDispatch?.defaultVariant?.isSelfReference) {
    lines.push(`        if (instance.GetType() == typeof(${typeName}))`);
    lines.push("        {");
    lines.push(
      `            instance._raw = (Dictionary<string, object?>)CloneRawValue(data)!;`,
    );
    lines.push("        }");
    lines.push("");
  }
  if (type.additionalProperties) {
    // A base loader re-captures after variant dispatch; IsKnownWireKey is virtual so
    // the variant's own key set applies.
    lines.push(
      "        instance.AdditionalProperties = new Dictionary<string, object?>();",
    );
    lines.push("        foreach (var entry in data)");
    lines.push("        {");
    lines.push("            if (!instance.IsKnownWireKey(entry.Key))");
    lines.push("            {");
    lines.push(
      "                instance.AdditionalProperties[entry.Key] = entry.Value;",
    );
    lines.push("            }");
    lines.push("        }");
    lines.push("");
  }

  // ProcessOutput
  lines.push("        if (context is not null)");
  lines.push("        {");
  lines.push(`            instance = context.ProcessOutput(instance);`);
  lines.push("        }");
  lines.push("        return instance;");
  lines.push("    }");
  lines.push("");
}

function emitLoadAssignment(
  assign: LoadAssignment,
  findType: (name: string) => TypeDecl | undefined,
  lines: string[],
): void {
  const propName = toPascalCase(assign.fieldName);
  const varName = `${assign.fieldName}Value`;

  lines.push(
    `        if (data.TryGetValue(${csStringLiteral(assign.sourceName)}, out var ${varName}) && ${varName} is not null)`,
  );
  lines.push("        {");
  lines.push(
    `            ${getLoadExpression(assign, propName, varName, findType)}`,
  );
  lines.push("        }");
  lines.push("");
}

function getLoadExpression(
  assign: LoadAssignment,
  propName: string,
  varName: string,
  findType: (name: string) => TypeDecl | undefined,
): string {
  // Named enum — parse from string (skip open enums — they use string)
  if (assign.enumName && !assign.isOpenEnum) {
    const csEnumName = toPascalCase(assign.enumName);
    return `instance.${propName} = ${csEnumName}Parser.Parse(${varName}.ToString()!);`;
  }
  if (
    assign.enumName &&
    assign.isOpenEnum &&
    Object.keys(assign.parseAliases).length > 0
  ) {
    return `instance.${propName} = ${varName}.ToString()! switch { ${renderCSharpAliasSwitchArms(assign.parseAliases)}_ => ${varName}.ToString()! };`;
  }
  const cat = assign.category;
  switch (cat.kind) {
    case "scalar": {
      const csType = CSHARP_TYPE_MAP[cat.scalarType] || "object";
      if (csType === "string") {
        return `instance.${propName} = ${varName}.ToString()!;`;
      }

      if (NON_NULLABLE_VALUE_TYPES.has(csType)) {
        const convertMethod = CONVERT_MAP[csType];
        return `instance.${propName} = Convert.To${convertMethod}(${varName});`;
      }
      // object/unknown
      return `instance.${propName} = ${varName};`;
    }
    case "dict":
      return csharpDictLoadExpression(assign, propName, varName);
    case "complex":
      return `instance.${propName} = ${cat.typeName}.Load(${varName}.GetDictionary(${cat.typeName}.ShorthandProperty), context!.At(${csStringLiteral(assign.sourceName)}));`;
    case "collection_complex":
      return `instance.${propName} = Load${propName}(${varName}, context!.At(${csStringLiteral(assign.sourceName)}));`;
    case "collection_scalar": {
      const csType = CSHARP_TYPE_MAP[cat.scalarType] || "object";
      if (csType === "string") {
        return `instance.${propName} = (${varName} as IEnumerable<object>)?.Select(x => x?.ToString()!).ToList() ?? [];`;
      }
      if (NON_NULLABLE_VALUE_TYPES.has(csType)) {
        const convertMethod = CONVERT_MAP[csType];
        return `instance.${propName} = (${varName} as IEnumerable<object>)?.Select(x => Convert.To${convertMethod}(x)).ToList() ?? [];`;
      }
      return `instance.${propName} = (${varName} as IEnumerable<object>)?.ToList() ?? [];`;
    }
  }
}

// ============================================================================
// Collection Load Helper
// ============================================================================

function emitCollectionLoadHelper(
  helper: CollectionHelperDecl,
  findType: (name: string) => TypeDecl | undefined,
  lines: string[],
): void {
  const propName = toPascalCase(helper.propertyName);
  const elemType = helper.elementTypeName.name;

  // Determine primary property for scalar shorthand in dict format
  const elemTypeDecl = findType(elemType);
  let primaryProp: string | null = null;
  if (helper.entryShorthand?.valueField) {
    primaryProp = helper.entryShorthand.valueField;
  } else if (elemTypeDecl?.coercionProperty) {
    primaryProp = elemTypeDecl.coercionProperty;
  } else if (helper.innerFields.length > 0) {
    primaryProp = helper.innerFields[0];
  }

  lines.push("");
  lines.push("    /// <summary>");
  lines.push(`    /// Load a list of ${elemType} from a dictionary or list.`);
  lines.push("    /// </summary>");
  lines.push(
    `    public static IList<${elemType}> Load${propName}(object data, LoadContext? context)`,
  );
  lines.push("    {");
  lines.push(`        var result = new List<${elemType}>();`);
  lines.push("");
  lines.push("        if (data is System.Collections.IDictionary)");
  lines.push("        {");
  lines.push("            var dict = data.GetDictionary();");
  lines.push("            // Convert named dictionary to list");
  lines.push("            foreach (var kvp in dict)");
  lines.push("            {");
  lines.push("                if (kvp.Value is IEnumerable<object>)");
  lines.push("                {");
  lines.push("                    throw new ArgumentException(");
  lines.push(
    `                        $"{(string.IsNullOrEmpty(context?.Path) ? "${helper.propertyName}" : context.Path)}.{kvp.Key}: invalid named collection entry category array. " +`,
  );
  lines.push(
    `                        $"'${helper.propertyName}' must be a flat list of objects or a name-keyed dict — " +`,
  );
  lines.push(
    `                        "not a nested {" + kvp.Key + ": [...]} structure.");`,
  );
  lines.push("                }");
  lines.push(
    "                var itemDict = new Dictionary<string, object?>(kvp.Value.GetDictionary());",
  );
  lines.push("                if (itemDict.Count > 0)");
  lines.push("                {");
  lines.push("                    // Value is an object, add name to it");
  lines.push('                    itemDict["name"] = kvp.Key;');
  lines.push(
    `                    result.Add(${elemType}.Load(itemDict, context?.At(kvp.Key)));`,
  );
  lines.push("                }");
  lines.push("                else");
  lines.push("                {");
  lines.push(
    "                    // Value is a scalar, infer the entry shape from its runtime type",
  );
  lines.push(
    "                    var newDict = new Dictionary<string, object?>",
  );
  lines.push("                    {");
  lines.push('                        ["name"] = kvp.Key,');
  lines.push(
    `                        [${csStringLiteral(primaryProp || "")}] = kvp.Value`,
  );
  lines.push("                    };");
  emitCsEntryShorthandArms(helper, lines);
  lines.push(
    `                    result.Add(${elemType}.Load(newDict, context?.At(kvp.Key)));`,
  );
  lines.push("                }");
  lines.push("            }");
  lines.push("        }");
  lines.push("        else if (data is IEnumerable<object> list)");
  lines.push("        {");
  lines.push("            var itemIndex = 0;");
  lines.push("            foreach (var item in list)");
  lines.push("            {");
  lines.push(
    `                var itemDict = item.GetDictionary(${elemType}.ShorthandProperty);`,
  );
  lines.push("                if (itemDict.Count > 0)");
  lines.push("                {");
  lines.push(
    `                    result.Add(${elemType}.Load(itemDict, context?.AtIndex(itemIndex)));`,
  );
  lines.push("                }");
  lines.push("                itemIndex++;");
  lines.push("            }");
  lines.push("        }");
  lines.push("");
  lines.push("        return result;");
  lines.push("    }");
  lines.push("");
}

// ============================================================================
// LoadKind (polymorphic dispatch)
// ============================================================================

/**
 * Does this dispatch absorb unrecognized discriminator values into a carrier rather than
 * rejecting them? Mirrors `absorbsUnknownIntoBase` in the Go emitter and the identically
 * named predicates in the TypeScript and Python emitters, so every backend agrees on which
 * schemas are open.
 */
function absorbsUnknownValues(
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

/**
 * An abstract base with an open discriminator has no wildcard self-variant, and C# emits
 * `abstract class` for it, so unrecognized values need a concrete subclass to land in.
 */
function needsUnknownCarrier(type: TypeDecl): boolean {
  const dispatch = type.polymorphicDispatch;
  if (!dispatch || !type.isAbstract) {
    return false;
  }
  return !dispatch.defaultVariant && !isClosedPolymorphicDispatch(dispatch);
}

function unknownCarrierName(parentName: string): string {
  return `Unknown${parentName}`;
}

/**
 * Emit the concrete carrier for an abstract base whose discriminator is open.
 *
 * Rust models polymorphism as an enum and adds an `Unknown { kind_name, raw }` variant.
 * C# models it as class inheritance, so the equivalent is a concrete subclass: the base
 * stays `abstract`, honouring the schema's `@abstract`, and unrecognized discriminator
 * values land here rather than throwing.
 *
 * The carrier declares no discriminator property of its own. `<T>.Load` calls `LoadKind`
 * first and then applies the base's own assignments to whatever instance came back, so the
 * exact unrecognized value is already preserved. It needs no `Save` override either: the
 * base's `Save` seeds its result from `_raw`.
 */
function emitUnknownCarrier(type: TypeDecl, lines: string[]): void {
  const parentName = type.typeName.name;
  const carrier = unknownCarrierName(parentName);

  lines.push("");
  lines.push("/// <summary>");
  lines.push(
    `/// Carries a ${parentName} whose discriminator value matches no known subtype.`,
  );
  lines.push(
    "/// The unrecognized value stays on the discriminator property and every key the schema",
  );
  lines.push(
    `/// does not declare is preserved verbatim, so an unknown ${parentName} survives a`,
  );
  lines.push("/// load/save round-trip unchanged.");
  lines.push("/// </summary>");
  lines.push(`public sealed partial class ${carrier} : ${parentName}`);
  lines.push("{");
  lines.push("    /// <summary>");
  lines.push(
    `    /// Load an unrecognized ${parentName}, retaining its complete payload.`,
  );
  lines.push("    /// </summary>");
  lines.push(
    `    public static new ${carrier} Load(Dictionary<string, object?> data, LoadContext? context = null)`,
  );
  lines.push("    {");
  lines.push(`        var instance = new ${carrier}();`);
  lines.push(
    "        instance._raw = (Dictionary<string, object?>)CloneRawValue(data)!;",
  );
  for (const a of type.load.assignments) {
    lines.push(
      `        instance._raw.Remove(${csStringLiteral(a.sourceName)});`,
    );
  }
  lines.push("        return instance;");
  lines.push("    }");
  lines.push("}");
  lines.push("");
}

function emitLoadKind(type: TypeDecl, lines: string[]): void {
  const dispatch = type.polymorphicDispatch!;
  const typeName = type.typeName.name;
  const isClosed = isClosedPolymorphicDispatch(dispatch);
  const carrier = needsUnknownCarrier(type)
    ? unknownCarrierName(typeName)
    : undefined;
  lines.push("");
  lines.push("    /// <summary>");
  lines.push(`    /// Load polymorphic ${typeName} based on discriminator.`);
  lines.push("    /// </summary>");
  lines.push(
    `    private static ${typeName} LoadKind(Dictionary<string, object?> data, LoadContext? context)`,
  );
  lines.push("    {");
  // The up-front guard rejects an absent/blank discriminator unless there is a
  // DECLARED wildcard `*` variant (a default variant that is NOT a base
  // self-reference) to route it to: that catch-all absorbs absent/blank (matching
  // the @dispatch rail) so the coerce shorthand (object with no discriminator)
  // still hydrates. A closed union, an abstract open union with only an unknown
  // carrier, AND a non-abstract open union that falls back to its own base by
  // self-reference all still reject absent/blank up front — a blank discriminator
  // names no variant. Unknown non-blank values still route via the `_` arm.
  const throwsOnUnknown =
    !dispatch.defaultVariant || dispatch.defaultVariant.isSelfReference;
  if (throwsOnUnknown) {
    lines.push(
      `        if (!data.TryGetValue(${csStringLiteral(discriminatorWireKey(dispatch))}, out var discriminatorValue) || discriminatorValue is not string discriminator || discriminator == "")`,
    );
    lines.push("        {");
    lines.push(
      `            throw new ArgumentException("Invalid ${typeName} discriminator field '${dispatch.discriminatorField}': expected non-blank string");`,
    );
    lines.push("        }");
  } else {
    lines.push(
      `        var discriminator = data.TryGetValue(${csStringLiteral(discriminatorWireKey(dispatch))}, out var discriminatorValue) && discriminatorValue is string discriminatorString ? discriminatorString : "";`,
    );
  }
  lines.push("");
  lines.push("        return discriminator switch");
  lines.push("        {");

  for (const variant of dispatch.variants) {
    lines.push(
      `            "${variant.value}" => ${variant.typeName.name}.Load(data, context),`,
    );
  }

  // Default handling
  if (dispatch.defaultVariant) {
    if (dispatch.defaultVariant.isSelfReference) {
      lines.push(`            _ => new ${typeName}(),`);
    } else {
      lines.push(
        `            _ => ${dispatch.defaultVariant.typeName.name}.Load(data, context),`,
      );
    }
  } else if (carrier) {
    lines.push(`            _ => ${carrier}.Load(data, context),`);
  } else if (isClosed || dispatch.isAbstract) {
    lines.push(
      `            _ => throw new ArgumentException($"Unknown ${typeName} discriminator field '${dispatch.discriminatorField}' value: {discriminator}"),`,
    );
  } else {
    lines.push(`            _ => new ${typeName}(),`);
  }

  lines.push("        };");

  lines.push("");
  lines.push("    }");
  lines.push("");
}

// ============================================================================
// Save region
// ============================================================================

function emitSaveRegion(
  type: TypeDecl,
  allTypes: TypeDecl[],
  findType: (name: string) => TypeDecl | undefined,
  lines: string[],
): void {
  lines.push("    #region Save Methods");
  lines.push("");

  // Main Save method
  emitSaveMethod(type, allTypes, lines);

  // ToWire method (only when wire mappings exist)
  if (type.wire) {
    emitToWireMethod(type, lines);
    emitFromWireMethod(type, lines);
  }

  // Collection save helpers
  for (const helper of type.collectionHelpers) {
    emitCollectionSaveHelper(helper, lines);
  }

  // ToYaml, ToJson, FromJson, FromYaml
  emitSerializationMethods(type, lines);

  lines.push("    #endregion");
}

function emitSaveMethod(
  type: TypeDecl,
  allTypes: TypeDecl[],
  lines: string[],
): void {
  const typeName = type.typeName.name;
  const hasBase = type.save.hasBase;
  const hasChildren = type.polymorphicDispatch !== null || type.isAbstract;
  // virtual if has children, override if has base
  let modifier = "";
  if (hasBase) {
    modifier = "override ";
  } else if (hasChildren) {
    modifier = "virtual ";
  }

  lines.push("    /// <summary>");
  lines.push(`    /// Save the ${typeName} instance to a dictionary.`);
  lines.push("    /// </summary>");
  lines.push(
    '    /// <param name="context">Optional context with pre/post processing callbacks.</param>',
  );
  lines.push(
    "    /// <returns>The dictionary representation of this instance.</returns>",
  );
  lines.push(
    `    public ${modifier}Dictionary<string, object?> Save(SaveContext? context = null)`,
  );
  lines.push("    {");
  lines.push("        var obj = this;");
  lines.push("        if (context is not null)");
  lines.push("        {");
  lines.push("            obj = context.ProcessObject(obj);");
  lines.push("        }");
  lines.push("");
  lines.push("");

  if (hasBase) {
    lines.push("        // Start with parent class properties");
    lines.push("        var result = base.Save(context);");
  } else if (absorbsUnknownValues(type.polymorphicDispatch)) {
    lines.push(
      "        var result = (Dictionary<string, object?>)CloneRawValue(obj._raw)!;",
    );
  } else {
    lines.push("        var result = new Dictionary<string, object?>();");
  }

  lines.push("");

  // Per-field saves
  for (const assign of type.save.assignments) {
    emitSaveAssignment(assign, lines);
  }
  if (type.additionalProperties && !type.additionalProperties.inherited) {
    // Undeclared fields follow the declared ones; a declared wire key always wins.
    lines.push(
      "        foreach (var entry in obj.AdditionalProperties ?? new())",
    );
    lines.push("        {");
    lines.push("            if (!obj.IsKnownWireKey(entry.Key))");
    lines.push("            {");
    lines.push("                result[entry.Key] = entry.Value;");
    lines.push("            }");
    lines.push("        }");
  }

  // ProcessDict only if no base
  if (!hasBase) {
    lines.push("");
    lines.push("        if (context is not null)");
    lines.push("        {");
    lines.push("            result = context.ProcessDict(result);");
    lines.push("        }");
  }

  lines.push("");
  lines.push("        return result;");
  lines.push("    }");
  lines.push("");
}

function emitToWireMethod(type: TypeDecl, lines: string[]): void {
  const wire = type.wire!;
  if (wire.nested) {
    emitNestedToWireMethod(wire, lines);
    return;
  }

  lines.push("    /// <summary>");
  lines.push(
    `    /// Convert this instance to a provider-specific wire-format dictionary.`,
  );
  lines.push("    /// </summary>");
  lines.push(
    '    /// <param name="provider">The provider name (e.g., "openai", "anthropic").</param>',
  );
  lines.push(
    "    /// <returns>A dictionary with provider-specific field names.</returns>",
  );
  lines.push("    public Dictionary<string, object?> ToWire(string provider)");
  lines.push("    {");
  lines.push("        var data = Save();");
  lines.push("        var result = new Dictionary<string, object?>();");
  lines.push(
    "        var wireMap = new Dictionary<string, Dictionary<string, string>>",
  );
  lines.push("        {");

  for (const mapping of wire.mappings) {
    const entries = Object.entries(mapping.wireNames);
    const inner = entries
      .map(
        ([provider, wireName]) =>
          `[${csStringLiteral(provider)}] = ${csStringLiteral(wireName)}`,
      )
      .join(", ");
    lines.push(
      `            [${csStringLiteral(assignmentWireKey(mapping))}] = new Dictionary<string, string> { ${inner} },`,
    );
  }

  lines.push("        };");
  lines.push("        foreach (var (key, value) in data)");
  lines.push("        {");
  lines.push(
    "            if (wireMap.TryGetValue(key, out var mapping) && mapping.TryGetValue(provider, out var wireName))",
  );
  lines.push("                result[wireName] = value;");
  lines.push("        }");
  lines.push("        return result;");
  lines.push("    }");
  lines.push("");
}

function emitFromWireMethod(type: TypeDecl, lines: string[]): void {
  const wire = type.wire!;
  const typeName = type.typeName.name;
  if (wire.nested) {
    emitNestedFromWireMethod(type, lines);
    return;
  }

  lines.push("    /// <summary>");
  lines.push(
    "    /// Load an instance from a provider-specific wire-format dictionary.",
  );
  lines.push("    /// </summary>");
  lines.push(
    '    /// <param name="provider">The provider name (e.g., "openai", "anthropic").</param>',
  );
  lines.push(
    '    /// <param name="data">A dictionary with provider-specific field names.</param>',
  );
  lines.push(
    '    /// <param name="context">Optional context with pre/post processing callbacks.</param>',
  );
  lines.push(`    /// <returns>The loaded ${typeName} instance.</returns>`);
  lines.push(
    `    public static ${typeName} FromWire(string provider, Dictionary<string, object?> data, LoadContext? context = null)`,
  );
  lines.push("    {");
  lines.push(
    "        var wireMap = new Dictionary<string, Dictionary<string, string>>",
  );
  lines.push("        {");

  for (const mapping of wire.mappings) {
    const entries = Object.entries(mapping.wireNames);
    const inner = entries
      .map(
        ([provider, wireName]) =>
          `[${csStringLiteral(provider)}] = ${csStringLiteral(wireName)}`,
      )
      .join(", ");
    lines.push(
      `            [${csStringLiteral(assignmentWireKey(mapping))}] = new Dictionary<string, string> { ${inner} },`,
    );
  }

  lines.push("        };");
  lines.push("        var inverse = new Dictionary<string, string>();");
  lines.push("        foreach (var (field, mapping) in wireMap)");
  lines.push("        {");
  lines.push(
    "            if (mapping.TryGetValue(provider, out var wireName))",
  );
  lines.push("                inverse[wireName] = field;");
  lines.push("        }");
  lines.push("        var canonical = new Dictionary<string, object?>();");
  lines.push("        foreach (var (key, value) in data)");
  lines.push(
    "            canonical[inverse.TryGetValue(key, out var field) ? field : key] = value;",
  );
  lines.push(`        return Load(canonical, context);`);
  lines.push("    }");
  lines.push("");
}

// Nested wire paths: each provider entry is an array of path segments. `ToWire`
// creates (and shares) intermediate objects; `FromWire` extracts each nested
// leaf, prunes containers the extraction emptied, and passes other keys through.

function csWirePathMap(wire: WireDecl, lines: string[]): void {
  lines.push(
    "        var wireMap = new Dictionary<string, Dictionary<string, string[]>>",
  );
  lines.push("        {");
  for (const mapping of wire.mappings) {
    const inner = wirePathEntries(mapping)
      .map(
        ([provider, path]) =>
          `[${csStringLiteral(provider)}] = new[] { ${path.map((segment) => csStringLiteral(segment)).join(", ")} }`,
      )
      .join(", ");
    lines.push(
      `            [${csStringLiteral(assignmentWireKey(mapping))}] = new Dictionary<string, string[]> { ${inner} },`,
    );
  }
  lines.push("        };");
}

function emitNestedToWireMethod(wire: WireDecl, lines: string[]): void {
  lines.push("    /// <summary>");
  lines.push(
    `    /// Convert this instance to a provider-specific wire-format dictionary.`,
  );
  lines.push("    /// </summary>");
  lines.push(
    '    /// <param name="provider">The provider name (e.g., "openai", "anthropic").</param>',
  );
  lines.push(
    "    /// <returns>A dictionary with provider-specific field names.</returns>",
  );
  lines.push("    public Dictionary<string, object?> ToWire(string provider)");
  lines.push("    {");
  lines.push("        var data = Save();");
  lines.push("        var result = new Dictionary<string, object?>();");
  csWirePathMap(wire, lines);
  lines.push("        foreach (var (key, value) in data)");
  lines.push("        {");
  lines.push(
    "            if (!wireMap.TryGetValue(key, out var mapping) || !mapping.TryGetValue(provider, out var path))",
  );
  lines.push("                continue;");
  lines.push("            var target = result;");
  lines.push("            for (var i = 0; i < path.Length - 1; i++)");
  lines.push("            {");
  lines.push(
    "                if (!target.TryGetValue(path[i], out var child) || child is not Dictionary<string, object?> childMap)",
  );
  lines.push("                {");
  lines.push("                    childMap = new Dictionary<string, object?>();");
  lines.push("                    target[path[i]] = childMap;");
  lines.push("                }");
  lines.push("                target = childMap;");
  lines.push("            }");
  lines.push("            target[path[^1]] = value;");
  lines.push("        }");
  lines.push("        return result;");
  lines.push("    }");
  lines.push("");
}

function emitNestedFromWireMethod(type: TypeDecl, lines: string[]): void {
  const wire = type.wire!;
  const typeName = type.typeName.name;

  lines.push("    /// <summary>");
  lines.push(
    "    /// Load an instance from a provider-specific wire-format dictionary.",
  );
  lines.push("    /// </summary>");
  lines.push(
    '    /// <param name="provider">The provider name (e.g., "openai", "anthropic").</param>',
  );
  lines.push(
    '    /// <param name="data">A dictionary with provider-specific field names.</param>',
  );
  lines.push(
    '    /// <param name="context">Optional context with pre/post processing callbacks.</param>',
  );
  lines.push(`    /// <returns>The loaded ${typeName} instance.</returns>`);
  lines.push(
    `    public static ${typeName} FromWire(string provider, Dictionary<string, object?> data, LoadContext? context = null)`,
  );
  lines.push("    {");
  csWirePathMap(wire, lines);
  lines.push(
    "        static bool Take(Dictionary<string, object?> container, string[] path, int index, out object? value)",
  );
  lines.push("        {");
  lines.push("            var head = path[index];");
  lines.push("            if (index == path.Length - 1)");
  lines.push("                return container.Remove(head, out value);");
  lines.push("            value = null;");
  lines.push(
    "            if (!container.TryGetValue(head, out var child) || child is not IDictionary<string, object?> childMap)",
  );
  lines.push("                return false;");
  lines.push("            var copy = new Dictionary<string, object?>(childMap);");
  lines.push("            if (!Take(copy, path, index + 1, out value))");
  lines.push("                return false;");
  lines.push("            if (copy.Count == 0)");
  lines.push("                container.Remove(head);");
  lines.push("            else");
  lines.push("                container[head] = copy;");
  lines.push("            return true;");
  lines.push("        }");
  lines.push("        var remaining = new Dictionary<string, object?>(data);");
  lines.push("        var extracted = new Dictionary<string, object?>();");
  lines.push("        var inverse = new Dictionary<string, string>();");
  lines.push("        foreach (var (field, mapping) in wireMap)");
  lines.push("        {");
  lines.push("            if (!mapping.TryGetValue(provider, out var path))");
  lines.push("                continue;");
  lines.push("            if (path.Length == 1)");
  lines.push("            {");
  lines.push("                inverse[path[0]] = field;");
  lines.push("                continue;");
  lines.push("            }");
  lines.push("            if (Take(remaining, path, 0, out var value))");
  lines.push("                extracted[field] = value;");
  lines.push("        }");
  lines.push("        var canonical = new Dictionary<string, object?>();");
  lines.push("        foreach (var (key, value) in remaining)");
  lines.push(
    "            canonical[inverse.TryGetValue(key, out var field) ? field : key] = value;",
  );
  lines.push("        foreach (var (key, value) in extracted)");
  lines.push("            canonical[key] = value;");
  lines.push(`        return Load(canonical, context);`);
  lines.push("    }");
  lines.push("");
}

function emitSaveAssignment(assign: SaveAssignment, lines: string[]): void {
  const propName = toPascalCase(assign.fieldName);
  const cat = assign.category;

  lines.push("");

  if (shouldOmitAbsentOnSave(assign)) {
    lines.push(`        if (obj.${propName} is not null)`);
    lines.push("        {");
    lines.push(`            ${getSaveExpression(assign, propName)}`);
    lines.push("        }");
    if (isRequiredNullable(assign)) {
      lines.push("        else");
      lines.push("        {");
      lines.push(
        `            result[${csStringLiteral(assign.targetName)}] = null;`,
      );
      lines.push("        }");
    }
  } else {
    lines.push(`        ${getSaveExpression(assign, propName)}`);
  }

  lines.push("");
}

function getSaveExpression(assign: SaveAssignment, propName: string): string {
  // Named enum — serialize as string (skip open enums — they're already string)
  if (assign.enumName && !assign.isOpenEnum) {
    const valueExpr = assign.isOptional
      ? `obj.${propName}.Value`
      : `obj.${propName}`;
    return `result[${csStringLiteral(assign.targetName)}] = ${toPascalCase(assign.enumName)}Parser.ToValue(${valueExpr});`;
  }
  const cat = assign.category;
  switch (cat.kind) {
    case "scalar":
      return `result[${csStringLiteral(assign.targetName)}] = obj.${propName};`;
    case "dict":
      if (
        cat.valueType &&
        cat.valueType !== "unknown" &&
        !CSHARP_TYPE_MAP[cat.valueType]
      ) {
        return `result[${csStringLiteral(assign.targetName)}] = obj.${propName}.ToDictionary(kvp => kvp.Key, kvp => (object?)kvp.Value.Save(context));`;
      }
      return `result[${csStringLiteral(assign.targetName)}] = obj.${propName};`;
    case "complex":
      return `result[${csStringLiteral(assign.targetName)}] = obj.${propName}?.Save(context);`;
    case "collection_complex":
      return `result[${csStringLiteral(assign.targetName)}] = Save${propName}(obj.${propName}, context);`;
    case "collection_scalar":
      return `result[${csStringLiteral(assign.targetName)}] = obj.${propName};`;
  }
}

function csharpDictLoadExpression(
  assign: LoadAssignment,
  propName: string,
  varName: string,
): string {
  const valueType =
    assign.category.kind === "dict" ? assign.category.valueType : undefined;
  if (!valueType || valueType === "unknown") {
    return `instance.${propName} = ${varName}.GetDictionary()!;`;
  }
  const valueExpr = csharpDictValueLoadExpr(
    "kvp.Value",
    valueType,
    `context!.At(${csStringLiteral(assign.sourceName)}).At(kvp.Key)`,
  );
  return `instance.${propName} = ${varName}.GetDictionary()!.ToDictionary(kvp => kvp.Key, kvp => ${valueExpr});`;
}

function csharpDictValueLoadExpr(
  valueExpr: string,
  valueType: string,
  contextExpr: string,
): string {
  const csType = CSHARP_TYPE_MAP[valueType];
  if (csType === "string")
    return `(${valueExpr} ?? throw new ArgumentException(${contextExpr}.Path + ": expected non-null string")).ToString()!`;
  if (csType && NON_NULLABLE_VALUE_TYPES.has(csType)) {
    return `Convert.To${CONVERT_MAP[csType]}(${valueExpr})`;
  }
  if (csType === "object" || !valueType || valueType === "unknown")
    return valueExpr;
  return `${valueType}.Load(${valueExpr}.GetDictionary(${valueType}.ShorthandProperty), ${contextExpr})`;
}

// ============================================================================
// Collection Save Helper
// ============================================================================

/**
 * Emit the constant assignments that accompany an immediate-scalar collection entry.
 *
 * The scalar itself is already written into the dictionary against the declared
 * value field; these arms add the coercion's constants (typically the
 * discriminator) inferred from the scalar's runtime type. Without an
 * `@entryShorthand` declaration nothing is emitted and behaviour is unchanged.
 */
function emitCsEntryShorthandArms(
  helper: CollectionHelperDecl,
  lines: string[],
): void {
  const shorthand = helper.entryShorthand;
  if (!shorthand || shorthand.cases.length === 0) return;

  const indent = "                    ";
  let first = true;
  for (const entryCase of orderedEntryShorthandCases(shorthand.cases)) {
    const check = csScalarValueCheck(entryCase.scalarType);
    if (!check) continue;
    lines.push(`${indent}${first ? "if" : "else if"} (${check})`);
    lines.push(`${indent}{`);
    for (const a of entryCase.assignments) {
      lines.push(
        `${indent}    newDict[${csStringLiteral(a.fieldName)}] = ${csLiteral(a.literalValue)};`,
      );
    }
    lines.push(`${indent}}`);
    first = false;
  }
}

/**
 * Pattern matching a boxed value of the given TypeSpec scalar.
 *
 * `bool` is listed before the numeric patterns by `orderedEntryShorthandCases`
 * only incidentally; each pattern here is already mutually exclusive because C#
 * type patterns match the boxed runtime type exactly rather than by conversion.
 */
function csScalarValueCheck(scalarType: string): string | null {
  if (isIntegralScalar(scalarType))
    return "kvp.Value is int or long or short or byte";
  if (isFractionalScalar(scalarType))
    return "kvp.Value is double or float or decimal";
  if (isStringEncodedScalar(scalarType)) return "kvp.Value is string";
  if (isBooleanScalar(scalarType)) return "kvp.Value is bool";
  return null;
}

/**
 * Render a coercion constant as a C# literal, preserving its declared JSON type.
 *
 * The dictionary is `object?`, so a boxed literal of any kind is assignable.
 * Stringifying every constant would retype a schema expanding into a boolean or
 * numeric value.
 */
function csLiteral(value: string | number | boolean | null): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  return csStringLiteral(value);
}

/** A C# regular string literal; escapes the line terminators C# rejects in one. */
function csStringLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/\u0085/g, "\\u0085")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function emitCollectionSaveHelper(
  helper: CollectionHelperDecl,
  lines: string[],
): void {
  const propName = toPascalCase(helper.propertyName);
  const elemType = helper.elementTypeName.name;

  lines.push("");
  lines.push("    /// <summary>");
  lines.push(`    /// Save a list of ${elemType} to object or array format.`);
  lines.push("    /// </summary>");
  lines.push(
    `    public static object Save${propName}(IList<${elemType}> items, SaveContext? context)`,
  );
  lines.push("    {");
  lines.push("        context ??= new SaveContext();");
  lines.push("");

  if (helper.hasNameProperty) {
    lines.push("");
    lines.push(
      "        var serialized = items.Select(item => new Dictionary<string, object?>(item.Save(context))).ToList();",
    );
    lines.push("        foreach (var itemData in serialized)");
    lines.push("        {");
    lines.push(
      '            if (itemData.TryGetValue("name", out var nameValue) && nameValue is string { Length: 0 }) itemData.Remove("name");',
    );
    lines.push("        }");
    lines.push("");
    lines.push('        if (context.CollectionFormat == "array")');
    lines.push("        {");
    lines.push("            return serialized;");
    lines.push("        }");
    lines.push("");
    lines.push(
      "        var names = new HashSet<string>(StringComparer.Ordinal);",
    );
    lines.push("        foreach (var itemData in serialized)");
    lines.push("        {");
    lines.push(
      '            if (!itemData.TryGetValue("name", out var nameValue) || nameValue is not string { Length: > 0 } name || !names.Add(name)) return serialized;',
    );
    lines.push("        }");
    lines.push("");
    lines.push("        // Object format: use name as key");
    lines.push("        var result = new Dictionary<string, object?>();");
    lines.push("        for (var index = 0; index < items.Count; index++)");
    lines.push("        {");
    lines.push("            var item = items[index];");
    lines.push("            var itemData = serialized[index];");
    lines.push('            var name = (string)itemData["name"]!;');
    lines.push('            itemData.Remove("name");');
    lines.push("");
    lines.push("            // Check if we can use shorthand");
    lines.push(
      `            if (context.UseShorthand && ${elemType}.ShorthandProperty is string shorthandProp)`,
    );
    lines.push("            {");
    lines.push(
      "                if (itemData.Count == 1 && itemData.ContainsKey(shorthandProp))",
    );
    lines.push("                {");
    lines.push("                    result[name] = itemData[shorthandProp];");
    lines.push("                    continue;");
    lines.push("                }");
    lines.push("            }");
    lines.push("            result[name] = itemData;");
    lines.push("        }");
    lines.push("        return result;");
  } else {
    lines.push(
      "        // This collection type does not have a 'name' property, only array format is supported",
    );
    lines.push(
      "        return items.Select(item => item.Save(context)).ToList();",
    );
  }

  lines.push("");
  lines.push("    }");
  lines.push("");
}

// ============================================================================
// Serialization methods (ToYaml, ToJson, FromJson, FromYaml)
// ============================================================================

function emitSerializationMethods(type: TypeDecl, lines: string[]): void {
  const typeName = type.typeName.name;
  const new_ = type.base ? "new " : "";

  // ToYaml
  lines.push("");
  lines.push("    /// <summary>");
  lines.push(`    /// Convert the ${typeName} instance to a YAML string.`);
  lines.push("    /// </summary>");
  lines.push(
    '    /// <param name="context">Optional context with pre/post processing callbacks.</param>',
  );
  lines.push(
    "    /// <returns>The YAML string representation of this instance.</returns>",
  );
  lines.push(`    public ${new_}string ToYaml(SaveContext? context = null)`);
  lines.push("    {");
  lines.push("        context ??= new SaveContext();");
  lines.push("        return context.ToYaml(Save(context));");
  lines.push("    }");
  lines.push("");

  // ToJson
  lines.push("    /// <summary>");
  lines.push(`    /// Convert the ${typeName} instance to a JSON string.`);
  lines.push("    /// </summary>");
  lines.push(
    '    /// <param name="context">Optional context with pre/post processing callbacks.</param>',
  );
  lines.push(
    '    /// <param name="indent">Whether to indent the output. Defaults to true.</param>',
  );
  lines.push(
    "    /// <returns>The JSON string representation of this instance.</returns>",
  );
  lines.push(
    `    public ${new_}string ToJson(SaveContext? context = null, bool indent = true)`,
  );
  lines.push("    {");
  lines.push("        context ??= new SaveContext();");
  lines.push("        return context.ToJson(Save(context), indent);");
  lines.push("    }");
  lines.push("");

  // FromJson
  emitFromJson(type, lines);
  lines.push("");

  // FromYaml
  emitFromYaml(type, lines);
  lines.push("");
}

// ============================================================================
// FromJson
// ============================================================================

function emitFromJson(type: TypeDecl, lines: string[]): void {
  const typeName = type.typeName.name;
  const new_ = type.base ? "new " : "";
  const hasCoercions = type.load.coercions.length > 0;
  const hasCoercionProp = type.coercionProperty !== null;

  lines.push("    /// <summary>");
  lines.push(`    /// Load a ${typeName} instance from a JSON string.`);
  lines.push("    /// </summary>");
  lines.push('    /// <param name="json">The JSON string to parse.</param>');
  lines.push(
    '    /// <param name="context">Optional context with pre/post processing callbacks.</param>',
  );
  lines.push(`    /// <returns>The loaded ${typeName} instance.</returns>`);
  lines.push(
    `    public ${new_}static ${typeName} FromJson(string json, LoadContext? context = null)`,
  );
  lines.push("    {");
  lines.push("        using var doc = JsonDocument.Parse(json);");
  lines.push("        Dictionary<string, object?> dict;");

  if (hasCoercions || hasCoercionProp) {
    lines.push("        // Handle alternate representations");
    lines.push(
      "        if (doc.RootElement.ValueKind != JsonValueKind.Object)",
    );
    lines.push("        {");
    lines.push(
      "            var value = JsonUtils.GetJsonElementValue(doc.RootElement);",
    );

    if (hasCoercions) {
      lines.push("            dict = value switch");
      lines.push("            {");
      emitCoercionSwitchArms(
        type.load.coercions,
        type.coercionProperty,
        "                ",
        "value",
        lines,
      );
      lines.push("            };");
    } else {
      // Only coercionProperty, no typed coercions
      lines.push(`            dict = new Dictionary<string, object?>`);
      lines.push("            {");
      lines.push(
        `                [${csStringLiteral(type.coercionProperty!)}] = value`,
      );
      lines.push("            };");
    }

    lines.push("        }");
    lines.push("        else");
    lines.push("        {");
    lines.push(
      "            dict = JsonSerializer.Deserialize<Dictionary<string, object?>>(json, JsonUtils.Options)",
    );
    lines.push(
      '                ?? throw new ArgumentException("Failed to parse JSON as dictionary");',
    );
    lines.push("        }");
  } else {
    lines.push(
      "        dict = JsonSerializer.Deserialize<Dictionary<string, object?>>(json, JsonUtils.Options)",
    );
    lines.push(
      '            ?? throw new ArgumentException("Failed to parse JSON as dictionary");',
    );
  }

  lines.push("");
  lines.push("        return Load(dict, context);");
  lines.push("    }");
}

// ============================================================================
// FromYaml
// ============================================================================

function emitFromYaml(type: TypeDecl, lines: string[]): void {
  const typeName = type.typeName.name;
  const new_ = type.base ? "new " : "";
  const hasCoercions = type.load.coercions.length > 0;
  const hasCoercionProp = type.coercionProperty !== null;

  lines.push("    /// <summary>");
  lines.push(`    /// Load a ${typeName} instance from a YAML string.`);
  lines.push("    /// </summary>");
  lines.push('    /// <param name="yaml">The YAML string to parse.</param>');
  lines.push(
    '    /// <param name="context">Optional context with pre/post processing callbacks.</param>',
  );
  lines.push(`    /// <returns>The loaded ${typeName} instance.</returns>`);
  lines.push(
    `    public ${new_}static ${typeName} FromYaml(string yaml, LoadContext? context = null)`,
  );
  lines.push("    {");

  if (hasCoercions || hasCoercionProp) {
    lines.push(
      "        // Handle alternate representations - try object first, fall back to scalar",
    );
    lines.push("        Dictionary<string, object?>? dictResult = null;");
    lines.push("        try");
    lines.push("        {");
    lines.push(
      "            dictResult = YamlUtils.Deserializer.Deserialize<Dictionary<string, object?>>(yaml);",
    );
    lines.push("        }");
    lines.push("        catch (YamlDotNet.Core.YamlException)");
    lines.push("        {");
    lines.push(
      "            // Not a dictionary, will be handled as scalar below",
    );
    lines.push("        }");
    lines.push("");
    lines.push("        Dictionary<string, object?> dict;");
    lines.push("        if (dictResult is not null)");
    lines.push("        {");
    lines.push("            dict = dictResult;");
    lines.push("        }");
    lines.push("        else");
    lines.push("        {");
    lines.push("            // Parse as scalar with proper type inference");
    lines.push("            var parsed = YamlUtils.ParseScalar(yaml);");

    if (hasCoercions) {
      lines.push("            dict = parsed switch");
      lines.push("            {");
      emitCoercionSwitchArms(
        type.load.coercions,
        type.coercionProperty,
        "                ",
        "parsed",
        lines,
      );
      lines.push("            };");
    } else {
      lines.push(`            dict = new Dictionary<string, object?>`);
      lines.push("            {");
      lines.push(
        `                [${csStringLiteral(type.coercionProperty!)}] = parsed`,
      );
      lines.push("            };");
    }

    lines.push("        }");
  } else {
    lines.push(
      "        var dict = YamlUtils.Deserializer.Deserialize<Dictionary<string, object?>>(yaml)",
    );
    lines.push(
      '            ?? throw new ArgumentException("Failed to parse YAML as dictionary");',
    );
  }

  lines.push("");
  lines.push("        return Load(dict, context);");
  lines.push("    }");
}

// ============================================================================
// Coercion switch arms (shared between FromJson and FromYaml)
// ============================================================================

function emitCoercionSwitchArms(
  coercions: CoercionDecl[],
  coercionProperty: string | null,
  indent: string,
  switchVarName: string,
  lines: string[],
): void {
  // Track emitted types to avoid duplicates
  const emittedTypes = new Set<string>();

  for (const coercion of coercions) {
    const csharpType = CSHARP_TYPE_MAP[coercion.scalarType] || "object";
    const varName = `${csharpType}Value`;

    if (emittedTypes.has(csharpType)) continue;
    emittedTypes.add(csharpType);

    // Emit the main type arm
    lines.push(
      `${indent}${csharpType} ${varName} => new Dictionary<string, object?>`,
    );
    lines.push(`${indent}{`);
    for (const assign of coercion.assignments) {
      if (assign.isInput) {
        lines.push(
          `${indent}    [${csStringLiteral(assignmentWireKey(assign))}] = ${varName},`,
        );
      } else {
        lines.push(
          `${indent}    [${csStringLiteral(assignmentWireKey(assign))}] = "${assign.literalValue}",`,
        );
      }
    }
    lines.push(`${indent}},`);

    // Numeric widening: int → long, float → double
    if (csharpType === "int" && !emittedTypes.has("long")) {
      emittedTypes.add("long");
      lines.push(`${indent}long longValue => new Dictionary<string, object?>`);
      lines.push(`${indent}{`);
      for (const assign of coercion.assignments) {
        if (assign.isInput) {
          lines.push(
            `${indent}    [${csStringLiteral(assignmentWireKey(assign))}] = longValue,`,
          );
        } else {
          lines.push(
            `${indent}    [${csStringLiteral(assignmentWireKey(assign))}] = "${assign.literalValue}",`,
          );
        }
      }
      lines.push(`${indent}},`);
    }

    if (csharpType === "float" && !emittedTypes.has("double")) {
      emittedTypes.add("double");
      lines.push(
        `${indent}double doubleValue => new Dictionary<string, object?>`,
      );
      lines.push(`${indent}{`);
      for (const assign of coercion.assignments) {
        if (assign.isInput) {
          lines.push(
            `${indent}    [${csStringLiteral(assignmentWireKey(assign))}] = doubleValue,`,
          );
        } else {
          lines.push(
            `${indent}    [${csStringLiteral(assignmentWireKey(assign))}] = "${assign.literalValue}",`,
          );
        }
      }
      lines.push(`${indent}},`);
    }
  }

  // Default arm
  if (coercionProperty) {
    lines.push(`${indent}_ => new Dictionary<string, object?>`);
    lines.push(`${indent}{`);
    lines.push(
      `${indent}    [${csStringLiteral(coercionProperty)}] = ${switchVarName}`,
    );
    lines.push(`${indent}}`);
  } else {
    lines.push(
      `${indent}_ => throw new ArgumentException($"Unsupported scalar type")`,
    );
  }
}

// ============================================================================
// Factory methods
// ============================================================================

function emitFactoryRegion(
  type: TypeDecl,
  visitor: ExprVisitor,
  lines: string[],
): void {
  lines.push("");
  lines.push("    #region Factory Methods");

  for (const factory of type.factories) {
    emitFactoryMethod(factory, type, visitor, lines);
  }

  lines.push("");
  lines.push("    #endregion");
}

function emitFactoryMethod(
  factory: FactoryDecl,
  type: TypeDecl,
  visitor: ExprVisitor,
  lines: string[],
): void {
  const methodName = getCSharpFactoryMethodName(factory.name, type);
  const params = Object.entries(factory.params)
    .map(
      ([name, typeStr]) =>
        `${getCSharpFactoryParamType(typeStr)} ${csharpIdentifier(name)}`,
    )
    .join(", ");
  const body = visitor.visitExpr(factory.body);

  lines.push("");
  lines.push("    /// <summary>");
  lines.push(
    `    /// Create a ${type.typeName.name} with preset field values.`,
  );
  lines.push("    /// </summary>");
  lines.push(
    `    public static ${type.typeName.name} ${methodName}(${params})`,
  );
  lines.push("    {");
  lines.push(`        return ${body};`);
  lines.push("    }");
}

function getCSharpFactoryMethodName(
  factoryName: string,
  type: TypeDecl,
): string {
  const methodName = factoryName.charAt(0).toUpperCase() + factoryName.slice(1);
  const propertyNames = type.fields.map((f) => toPascalCase(f.name));
  // Also consider @method stubs that emit as properties (zero-param, non-verb names)
  for (const m of type.methods) {
    if (!isMethodStyle(m.name) && !m.params?.length) {
      propertyNames.push(toPascalCase(m.name));
    }
  }
  if (propertyNames.includes(methodName)) {
    return `Create${methodName}`;
  }
  return methodName;
}

function getCSharpFactoryParamType(typeStr: string): string {
  switch (typeStr) {
    case "string":
      return "string";
    case "boolean":
      return "bool";
    case "integer":
    case "int32":
      return "int";
    case "int64":
      return "long";
    case "int8":
    case "int16":
    case "safeint":
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
      return CSHARP_TYPE_MAP[typeStr];
    case "float":
    case "float32":
      return "float";
    case "float64":
      return "double";
    case "unknown":
      return "object?";
    default:
      return "object?";
  }
}

// ============================================================================
// Helper interface (contract for @method declarations)
// ============================================================================

/**
 * Verbs that indicate an action — zero-param @methods whose name starts with
 * one of these get emitted as C# methods. Everything else becomes a read-only
 * property. This preserves idiomatic C# naming (``message.Text`` is a property,
 * ``message.ToTextContent()`` is a method).
 */
const METHOD_VERB_PREFIXES = [
  "to",
  "get",
  "set",
  "fetch",
  "compute",
  "make",
  "build",
  "create",
  "load",
  "save",
  "convert",
  "parse",
  "format",
  "render",
  "serialize",
  "deserialize",
  "find",
  "calculate",
  "invoke",
  "execute",
  "run",
];

function isMethodStyle(name: string): boolean {
  const lower = name.toLowerCase();
  for (const prefix of METHOD_VERB_PREFIXES) {
    if (lower === prefix) return true;
    if (lower.startsWith(prefix) && name.length > prefix.length) {
      const next = name[prefix.length];
      if (next === next.toUpperCase() && next !== next.toLowerCase()) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Emit a C# interface ``I<TypeName>Helpers`` that declares the @method
 * contract. The generated partial class declares ``: I<TypeName>Helpers``,
 * so the C# compiler will error if a hand-written partial does not provide
 * every contract member. Zero-param queries emit as properties, everything
 * else as methods.
 */
function emitHelperInterface(type: TypeDecl, lines: string[]): void {
  const name = type.typeName.name;
  lines.push("");
  lines.push("/// <summary>");
  lines.push(`/// Helper contract for <see cref="${name}"/>.`);
  lines.push("///");
  lines.push(
    `/// Runtime implementations must provide these members on ${name} (via a`,
  );
  lines.push(
    `/// hand-written partial class). The C# compiler enforces conformance`,
  );
  lines.push(`/// because ${name} declares : I${name}Helpers.`);
  lines.push("/// </summary>");
  lines.push(`public partial interface I${name}Helpers`);
  lines.push("{");
  for (const m of type.methods) {
    const pascalName = toPascalCase(m.name);
    const ret = protocolCSharpType(m.returns);
    if (m.description) {
      emitXmlDocComment(m.description, "    ", lines);
    }
    const paramEntries = Object.entries(m.params);
    if (
      paramEntries.length === 0 &&
      !m.runtimeCancellable &&
      !isMethodStyle(m.name)
    ) {
      // Property-style: ``T Foo { get; }``
      lines.push(`    ${ret} ${pascalName} { get; }`);
    } else {
      const params = renderProtocolParameters(m.params, m.runtimeCancellable);
      lines.push(`    ${ret} ${pascalName}(${params});`);
    }
  }
  lines.push("}");
}

function emitHelperRegion(type: TypeDecl, lines: string[]): void {
  // Intentionally empty — the body of the partial class no longer contains
  // comments about helpers. The contract is expressed via the sibling
  // I<TypeName>Helpers interface emitted after the class.
  void type;
  void lines;
}
