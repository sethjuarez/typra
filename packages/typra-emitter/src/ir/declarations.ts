/**
 * Declaration IR — Type-level code generation for the emitter.
 *
 * This module defines the "declaration" IR that replaces Nunjucks templates.
 * Where the Expression IR (expansion.ts) handles factory/coercion bodies,
 * the Declaration IR handles entire type definitions: structs, fields,
 * load/save methods, polymorphic dispatch, collection helpers, and factories.
 *
 * Architecture:
 *   TypeNode graph → lowerFile() → FileDecl → emitPythonFile() → .py code
 *                                            → emitRustFile()   → .rs code
 *                                            → emitTypeScriptFile() → .ts code
 *                                            → emitCSharpFile() → .cs code
 *                                            → emitGoFile()     → .go code
 *
 * The lowering pass (lower.ts) converts the TypeNode graph into FileDecl trees.
 * Per-language emitter functions walk the FileDecl tree to produce code.
 *
 * Key design principle: PropertyCategory is the fundamental 5-way classification
 * that drives ALL per-property code generation across all languages.
 */

import { TypeName } from "./ast.js";
import { Expr } from "./expansion.js";

// ============================================================================
// PropertyCategory — the fundamental classification
// ============================================================================

/**
 * Every property in the type system falls into exactly one of these categories.
 * This classification determines:
 *   - Type annotation in each language
 *   - Default value
 *   - Load (deserialization) pattern
 *   - Save (serialization) pattern
 *   - Whether a collection helper is generated
 *
 * Templates previously computed this via chains of `if isScalar && isCollection && !isDict`.
 * Now it's classified once in the lowering pass.
 */
export type PropertyCategory =
  | { kind: "scalar"; scalarType: string }
  | { kind: "complex"; typeName: string }
  | { kind: "collection_scalar"; scalarType: string }
  | { kind: "collection_complex"; typeName: string }
  | { kind: "dict"; valueType?: string };

// ============================================================================
// EnumDef — a string-literal enum type
// ============================================================================

/**
 * Represents a named string-literal enum type (e.g., `Role`, `AuthenticationMode`).
 * Derived from TypeSpec `alias X = "a" | "b" | "c"` unions.
 *
 * Language emitters use this to produce:
 *   - Python: `Role = Literal["system", "user", ...]`
 *   - TypeScript: `type Role = "system" | "user" | ...`
 *   - C#: `public enum Role { ... }` (with JSON string conversion)
 *   - Rust: `pub enum Role { ... }` (with serde rename_all)
 *   - Go: `type Role string` with const block
 */
export interface EnumDef {
  /** Enum type name (PascalCase from the TypeSpec alias, e.g., "Role") */
  name: string;
  /** Known string values (e.g., ["system", "user", "assistant", "developer", "tool"]) */
  values: string[];
  /** Parse-only aliases keyed by canonical string value */
  parseAliases: Record<string, string[]>;
  /** True when the alias includes `| string` — accepts arbitrary strings beyond the known values */
  isOpen: boolean;
}

// ============================================================================
// FileDecl — a complete generated file
// ============================================================================

/**
 * Represents an entire generated source file.
 * Contains one or more types (parent + children for polymorphic types),
 * resolved imports, and file-level metadata.
 */
export interface FileDecl {
  /** Primary type name (used for file naming) */
  typeName: TypeName;
  /** All types defined in this file (parent first, then children) */
  types: TypeDecl[];
  /** Resolved imports — each entry maps a module to the symbols imported from it */
  imports: ImportRef[];
  /** Whether any type in the file is abstract */
  containsAbstract: boolean;
  /** String-literal enum types used by fields in this file */
  enums: EnumDef[];
  /** Semantic group derived from TSP source subfolder (e.g. "connection", "tools"). Empty string for root-level files. */
  group: string;
}

/**
 * A single import statement grouping: one module, multiple symbols.
 */
export interface ImportRef {
  /** Module/file to import from (e.g., "ContentPart" in Python, "content-part" in TS) */
  module: string;
  /** Symbols imported from that module (e.g., ["ContentPart", "TextPart"]) */
  names: string[];
  /** Semantic group of the imported module (e.g. "connection"). Empty string for root-level modules. */
  group: string;
}

// ============================================================================
// TypeDecl — a single type definition
// ============================================================================

/**
 * Represents a complete type definition (class/struct/dataclass).
 * Contains everything needed to generate the type and all its methods.
 */
export interface TypeDecl {
  /** Type name */
  typeName: TypeName;
  /** Parent type name (for inheritance) */
  base: TypeName | null;
  /** Whether this type is abstract (Python: ABC, C#: abstract, TS: abstract) */
  isAbstract: boolean;
  /** Whether this type is a protocol interface (Python: Protocol, TS: interface, Rust: trait, C#: interface, Go: interface) */
  isProtocol: boolean;
  /** Whether TypeSpec marks this model with @error. */
  isError?: boolean;
  /** Human-readable description for docstrings/comments */
  description: string;
  /** All fields defined on this type */
  fields: FieldDecl[];
  /** Dict key (the `@encodedName` JSON key when declared, else the property name) that receives scalar coercion value, if any */
  coercionProperty: string | null;
  /** Load method specification */
  load: LoadDecl;
  /** Save method specification */
  save: SaveDecl;
  /**
   * Whether this type participates in serialization (load/save). True when the
   * type is in the serialization closure of some `@serializable` root. Emitters
   * gate the load/save/ToJSON/ToYAML/FromJSON/FromYAML surface on this flag,
   * mirroring the `wire` opt-in. Defaults to true when the lowering is invoked
   * without a closure (direct API/test callers), preserving legacy behavior.
   */
  serialized: boolean;
  /** Factory methods (reuse Expr IR for bodies) */
  factories: FactoryDecl[];
  /** Collection helper methods (load_items/save_items for complex collections) */
  collectionHelpers: CollectionHelperDecl[];
  /** Polymorphic dispatch specification (if this type has a discriminator) */
  polymorphicDispatch: PolymorphicDispatchDecl | null;
  /** Method stubs to be implemented in extension modules */
  methods: MethodStubDecl[];
  /** Wire conversion specification (generated when any field has knownAs mappings) */
  wire: WireDecl | null;
  /**
   * Unknown-field passthrough (`...Record<unknown>` / `is Record<unknown>`, #336),
   * present only when this model or an ancestor declares it.
   */
  additionalProperties?: AdditionalPropertiesDecl;
}

/**
 * Unknown-field passthrough for a model whose string indexer is `unknown`. Load
 * captures every input key not in `knownWireKeys` into the runtime's
 * `additionalProperties` map; save writes the captured entries back after the
 * declared fields, skipping any key in `knownWireKeys` (declared fields win).
 */
export interface AdditionalPropertiesDecl {
  /** Every declared wire key of the model, including inherited fields and the discriminator. */
  knownWireKeys: string[];
  /** True when an ancestor already declares the passthrough (inherited member). */
  inherited: boolean;
}

// ============================================================================
// FieldDecl — a single field/property
// ============================================================================

/**
 * Represents a single field on a type.
 * The category determines ALL code generation patterns for this field.
 */
export interface FieldDecl {
  /** Original property name from TypeSpec (camelCase) */
  name: string;
  /** Type name for annotations */
  typeName: TypeName;
  /** The fundamental classification that drives code generation */
  category: PropertyCategory;
  /** Whether this field is optional (None/null/nil default) */
  isOptional: boolean;
  /**
   * Required-but-nullable field (`x: T | null`, issue #339). Present (always `true`)
   * only for that shape: the value is typed like an optional field (`isOptional` is
   * also `true`), but load REQUIRES the key (an explicit `null` is accepted and leaves
   * the value unset) and save ALWAYS writes the key, as `null` when unset. Optional
   * nullable fields (`x?: T | null`) lower exactly like `x?: T` and do not carry it.
   */
  isNullable?: boolean;
  /**
   * Required nullable field declared `= null` (`x: T | null = null`). Present (always
   * `true`) only alongside {@link FieldDecl.isNullable}: load accepts an ABSENT key as
   * null instead of rejecting it; save is unchanged and always writes the key.
   */
  hasNullDefault?: boolean;
  /**
   * Optional nullable field (`x?: T | null`, issue #339). Present (always `true`) only
   * for that shape. It behaves like `x?: T` (omitted on save when unset); the flag only
   * lets runtimes that would otherwise reject an explicit `null` (Swift) treat it as unset.
   */
  isOptionalNullable?: boolean;
  /** Default value for the field (primitives only) */
  defaultValue: string | number | boolean | null;
  /** Whether TypeSpec explicitly declared a default, including collection defaults such as `#[]` */
  hasExplicitDefault?: boolean;
  /** Allowed string values (for enum-like constraints) */
  allowedValues: string[];
  /** Parse-only aliases keyed by canonical enum/string-union value */
  parseAliases: Record<string, string[]>;
  /** Named enum type for this field (e.g., "Role"), null if not an enum field */
  enumName: string | null;
  /** True when the enum includes a bare `string` variant (open — accepts any string) */
  isOpenEnum: boolean;
  /** Human-readable description for docstrings */
  description: string;
  /** Wire name mappings per provider (e.g., { openai: "max_completion_tokens" }) */
  knownAs: Record<string, string>;
  /**
   * Nested wire paths per provider, present only for providers whose `@knownAs`
   * name is a multi-segment path (e.g., { openai: ["reasoning", "effort"] }).
   * For those providers `knownAs` holds the path's top-level key.
   */
  knownAsPaths?: Record<string, string[]>;
  /**
   * Canonical dict/JSON/YAML key from `@encodedName("application/json", ...)`.
   * Present only when it differs from `name`; use {@link fieldWireKey} to read it.
   */
  serializedName?: string;
}

/** The canonical serialized dict key of a field (its encoded name, else its name). */
export function fieldWireKey(field: {
  name: string;
  serializedName?: string;
}): string {
  return field.serializedName ?? field.name;
}

// ============================================================================
// Field lowering descriptor — normalized target semantic decisions
// ============================================================================

export type LoweringTarget =
  | "typescript"
  | "python"
  | "go"
  | "csharp"
  | "java"
  | "rust"
  | "swift";

export type FieldStorageLowering = "typed-struct" | "value-backed";
export type OptionalWrapperLowering = "preserved" | "absorbed";
export type DiscriminatorAccessLowering =
  | "typed-member"
  | "serialized-wire-key";
export type CoerceExpansionLowering =
  | "typed-loader"
  | "canonical-value-expansion";

/**
 * Target capabilities that affect a field's semantic lowering. Syntax stays in
 * the target emitter; these flags are the single shared source of truth for
 * whether a field is represented as a typed model or a generic wire value.
 */
export interface LoweringTargetCapabilities {
  target: LoweringTarget;
  valueBackedComplexTypes: ReadonlySet<string>;
  valueBackedCollectionElementTypes: ReadonlySet<string>;
  valueBackedUnknown: boolean;
  valueBackingAbsorbsOptional: boolean;
  typedDiscriminatorAccess: DiscriminatorAccessLowering;
  valueBackedDiscriminatorAccess: DiscriminatorAccessLowering;
  valueBackedCoerceExpansion: CoerceExpansionLowering;
}

/**
 * Complete normalized lowering decision for one field. `wireKey` is canonical
 * and already includes `@encodedName`; target drivers must not reinterpret it.
 */
export interface FieldLoweringDescriptor {
  storage: FieldStorageLowering;
  /**
   * Collections remain typed containers, but complex elements may use the
   * target's generic value representation. Null for non-complex collections.
   */
  collectionElementStorage: FieldStorageLowering | null;
  optionalWrapper: OptionalWrapperLowering;
  discriminatorAccess: DiscriminatorAccessLowering;
  coerceExpansion: CoerceExpansionLowering;
  wireKey: string;
}

/**
 * Build the capability set for a supported runtime. Go uses generic value
 * representations for polymorphic/coerce-union fields; Rust does so for
 * recursive polymorphic references and coerce unions. Rust additionally uses
 * `Value::Null` as the absence sentinel and therefore absorbs the schema's
 * optional wrapper. Swift keeps a typed enum but reads its discriminator from
 * the enum's canonical serialized representation.
 */
export function loweringCapabilitiesForTarget(
  target: LoweringTarget,
  polymorphicTypeNames: ReadonlySet<string> = new Set(),
): LoweringTargetCapabilities {
  const valueBacked = target === "go" || target === "rust";
  return {
    target,
    valueBackedComplexTypes: valueBacked
      ? polymorphicTypeNames
      : new Set<string>(),
    // Go stores polymorphic collection elements as wire values. Rust's
    // collection helpers hydrate generated model structs.
    valueBackedCollectionElementTypes:
      target === "go" ? polymorphicTypeNames : new Set<string>(),
    valueBackedUnknown: valueBacked,
    valueBackingAbsorbsOptional: target === "rust",
    typedDiscriminatorAccess:
      target === "swift" ? "serialized-wire-key" : "typed-member",
    valueBackedDiscriminatorAccess: "serialized-wire-key",
    valueBackedCoerceExpansion:
      target === "rust" ? "canonical-value-expansion" : "typed-loader",
  };
}

/** Resolve a field's target lowering once from declaration IR + capabilities. */
export function resolveFieldLowering(
  field: Pick<
    FieldDecl,
    "name" | "serializedName" | "category" | "isOptional"
  >,
  capabilities: LoweringTargetCapabilities,
  options: { context?: "struct-field" | "variant-field" } = {},
): FieldLoweringDescriptor {
  const complexType =
    field.category.kind === "complex" ? field.category.typeName : undefined;
  const collectionComplexType =
    field.category.kind === "collection_complex"
      ? field.category.typeName
      : undefined;
  const valueBacked =
    complexType !== undefined &&
    isValueBackedTypeName(complexType, capabilities);
  return {
    storage: valueBacked ? "value-backed" : "typed-struct",
    collectionElementStorage:
      collectionComplexType === undefined
        ? null
        : capabilities.valueBackedCollectionElementTypes.has(
              collectionComplexType,
            ) ||
            (collectionComplexType === "unknown" &&
              capabilities.valueBackedUnknown)
          ? "value-backed"
          : "typed-struct",
    optionalWrapper:
      valueBacked &&
      field.isOptional &&
      capabilities.valueBackingAbsorbsOptional &&
      options.context !== "variant-field"
        ? "absorbed"
        : "preserved",
    discriminatorAccess: valueBacked
      ? capabilities.valueBackedDiscriminatorAccess
      : capabilities.typedDiscriminatorAccess,
    coerceExpansion: valueBacked
      ? capabilities.valueBackedCoerceExpansion
      : "typed-loader",
    wireKey: fieldWireKey(field),
  };
}

/** Shared primitive for target emitters that render storage syntax directly. */
export function isValueBackedTypeName(
  typeName: string,
  capabilities: LoweringTargetCapabilities,
): boolean {
  return (
    capabilities.valueBackedComplexTypes.has(typeName) ||
    (typeName === "unknown" && capabilities.valueBackedUnknown)
  );
}

/** Canonical dict key of a coercion assignment or `@knownAs` wire mapping. */
export function assignmentWireKey(assignment: {
  fieldName: string;
  sourceName?: string;
  serializedName?: string;
}): string {
  return (
    assignment.sourceName ?? assignment.serializedName ?? assignment.fieldName
  );
}

// ============================================================================
// LoadDecl — load/deserialization method
// ============================================================================

/**
 * Specification for the load()/load_from_value() static method.
 * The emitter generates per-property deserialization based on field categories.
 */
export interface LoadDecl {
  /** Coercion checks applied before dict validation (isinstance checks) */
  coercions: CoercionDecl[];
  /** Per-property load assignments, ordered by field order */
  assignments: LoadAssignment[];
  /** Whether this type dispatches to polymorphic subtypes */
  hasPolymorphicDispatch: boolean;
  /** Whether LoadContext hooks are applied (process_input, process_output) */
  hasContextHooks: boolean;
}

/**
 * A coercion check: if the input matches a scalar type, transform it.
 *
 * Emitters use `assignments` for direct property setting (no intermediate dict).
 */
export interface CoercionDecl {
  /** Scalar type name from TypeSpec (e.g., "string", "boolean", "int64") */
  scalarType: string;
  /** Structured assignments — each property to set on the new instance */
  assignments: CoercionAssignment[];
  /**
   * True when the coercion involves a dynamic discriminator value on a
   * type with child variants.  The emitter must call the dispatch method
   * (e.g. `load_kind()`) instead of constructing the instance directly.
   */
  needsDispatch: boolean;
}

/**
 * A single field assignment within a coercion.
 */
export interface CoercionAssignment {
  /** Property name (camelCase, as declared in TypeSpec) */
  fieldName: string;
  /** Dict key for the property when its `@encodedName` JSON key differs from `fieldName`. */
  sourceName?: string;
  /** True when the value comes from the scalar input data */
  isInput: boolean;
  /** Literal string value when `isInput` is false */
  literalValue?: string;
}

/**
 * A single property load assignment.
 * The category determines the deserialization pattern used by each language emitter.
 */
export interface LoadAssignment {
  /** Dict key to read (the `@encodedName` JSON key when declared, else the property name) */
  sourceName: string;
  /** Property name to assign to (camelCase — emitters apply their own casing) */
  fieldName: string;
  /** Category determines the load pattern */
  category: PropertyCategory;
  /** Whether the field is optional */
  isOptional: boolean;
  /** Required nullable field (see {@link FieldDecl.isNullable}). */
  isNullable?: boolean;
  /** Absent key loads as null (see {@link FieldDecl.hasNullDefault}). */
  hasNullDefault?: boolean;
  /** Optional nullable field (see {@link FieldDecl.isOptionalNullable}). */
  isOptionalNullable?: boolean;
  /** Parent type name (needed for calling collection helpers like Parent.load_items) */
  parentTypeName: string;
  /** Enum type name (if this field references a named enum) */
  enumName: string | null;
  /** Allowed values for enum fields */
  allowedValues: string[];
  /** Parse-only aliases keyed by canonical enum/string-union value */
  parseAliases: Record<string, string[]>;
  /** Default value (for fallback on missing/invalid data) */
  defaultValue: string | number | boolean | null;
  /** Whether TypeSpec explicitly declared a default */
  hasExplicitDefault?: boolean;
  /** Whether the enum is open (accepts arbitrary string values) */
  isOpenEnum: boolean;
}

// ============================================================================
// SaveDecl — save/serialization method
// ============================================================================

/**
 * Specification for the save() instance method.
 */
export interface SaveDecl {
  /** Per-property save assignments */
  assignments: SaveAssignment[];
  /** Whether to call super().save() first (has a base class) */
  hasBase: boolean;
  /** Whether SaveContext hooks are applied (process_object, process_dict) */
  hasContextHooks: boolean;
}

/**
 * A single property save assignment.
 */
export interface SaveAssignment {
  /** Dict key to write (the `@encodedName` JSON key when declared, else the property name) */
  targetName: string;
  /** Property name to read from (camelCase — emitters apply their own casing) */
  fieldName: string;
  /** Category determines the serialization pattern */
  category: PropertyCategory;
  /** Whether the field is optional (skip if null/None/nil) */
  isOptional: boolean;
  /** Required nullable field (see {@link FieldDecl.isNullable}). */
  isNullable?: boolean;
  /** Whether TypeSpec explicitly declared a default */
  hasExplicitDefault?: boolean;
  /** Parent type name (for collection save helpers) */
  parentTypeName: string;
  /** Enum type name (if this field references a named enum) */
  enumName: string | null;
  /** Whether the enum is open (accepts arbitrary string values) */
  isOpenEnum: boolean;
}

// ============================================================================
// PolymorphicDispatchDecl — discriminator-based type dispatch
// ============================================================================

/**
 * Specification for discriminator-based polymorphic dispatch.
 * Generated as load_kind() in Python, loadKind() in TS, switch in C#, etc.
 */
export interface PolymorphicDispatchDecl {
  /** Discriminator field name (e.g., "kind") */
  discriminatorField: string;
  /**
   * Dict key the discriminator is read from/written to, when `@encodedName` renames
   * it; absent otherwise. Use {@link discriminatorWireKey} to read it.
   */
  discriminatorSerializedName?: string;
  /** Concrete variant types with their discriminator values */
  variants: PolymorphicVariant[];
  /** Default/fallback type (wildcard or self-reference for non-abstract bases) */
  defaultVariant: PolymorphicDefault | null;
  /** Whether the base type is abstract (affects error handling on unknown values) */
  isAbstract: boolean;
  /** Whether the discriminator field is a closed enum/string union with no wildcard fallback */
  isClosed: boolean;
}

/**
 * Closed discriminator contracts must reject unknown values instead of selecting a fallback.
 *
 * A dispatch that has any fallback — a declared wildcard subtype, or a non-abstract base's
 * self-reference — is by definition not closed-rejecting: the fallback is the thing that
 * absorbs values no concrete variant claims. Treating such a dispatch as closed emits
 * validation that rejects those values before dispatch, leaving the fallback arm unreachable.
 */
/** The dict key the discriminator is serialized under. */
export function discriminatorWireKey(
  dispatch: PolymorphicDispatchDecl,
): string {
  return dispatch.discriminatorSerializedName ?? dispatch.discriminatorField;
}

export function isClosedPolymorphicDispatch(
  dispatch: PolymorphicDispatchDecl,
): boolean {
  return dispatch.isClosed && dispatch.defaultVariant === null;
}

/**
 * The explicit wildcard/default CHILD subtype of an open dispatch, when one is
 * declared (e.g. `CustomModel { provider: "*" }`). Returns null for a closed
 * dispatch, or for an open dispatch whose only fallback is the base's own
 * self-reference (there is no distinct child to route an unknown discriminator
 * to). This is the child-based `*` detection the behavioral resolver registry
 * shares with the shape loader's `*`-tolerance.
 */
export function explicitDefaultVariant(
  dispatch: PolymorphicDispatchDecl,
): PolymorphicDefault | null {
  return dispatch.defaultVariant && !dispatch.defaultVariant.isSelfReference
    ? dispatch.defaultVariant
    : null;
}

/**
 * A concrete polymorphic variant (a child type with a known discriminator value).
 */
export interface PolymorphicVariant {
  /** Discriminator value that selects this variant (e.g., "text", "function") */
  value: string;
  /** Type to construct when this variant is matched */
  typeName: TypeName;
}

/**
 * Default/fallback for polymorphic dispatch.
 */
export interface PolymorphicDefault {
  /** The fallback type */
  typeName: TypeName;
  /** Whether this is a self-reference (base type falling back to itself — avoid infinite recursion) */
  isSelfReference: boolean;
}

// ============================================================================
// CollectionHelperDecl — load_items/save_items for complex collections
// ============================================================================

/**
 * Specification for collection helper methods.
 * Generated for properties that are collections of complex types
 * (e.g., list[Tool], Vec<Property>).
 *
 * These handle the dict↔array format conversion:
 *   - Array format: [{ name: "a", kind: "b" }, ...]
 *   - Dict/object format: { "a": { kind: "b" }, ... }
 */
/**
 * Immediate-scalar expansion for an entry of a name-keyed collection.
 *
 * Declared via `@entryShorthand` on the element model. This is deliberately
 * distinct from the `@coerce` expansion: a bare scalar reaching a type directly
 * and a bare scalar reaching it as a named collection entry are different
 * contexts and may populate different fields.
 */
export interface EntryShorthandDecl {
  /** Element dict key (the `@encodedName` JSON key, else the field name) that receives the raw scalar value. */
  valueField: string;
  /**
   * Per-scalar-type constant assignments inferred from the element's `@coerce`
   * table — typically the discriminator. Excludes the `{value}` assignment,
   * which is redirected to `valueField`.
   */
  cases: EntryShorthandCase[];
}

/** One scalar arm of an `@entryShorthand` expansion. */
export interface EntryShorthandCase {
  /** Scalar type name from TypeSpec (e.g., "string", "integer", "float32") */
  scalarType: string;
  /** Constant field assignments applied for this scalar type. */
  assignments: EntryShorthandAssignment[];
}

/**
 * A constant field assignment within an entry-shorthand arm.
 *
 * `literalValue` keeps the value's original JSON type rather than stringifying
 * it, because a schema is free to expand into a non-string constant — for
 * example `#{ nullable: true, value: "{value}" }`. Emitting every constant as a
 * quoted string would silently retype such a field.
 */
export interface EntryShorthandAssignment {
  /** Element dict key (the `@encodedName` JSON key, else the property name) */
  fieldName: string;
  /** Constant value, preserving its declared JSON type. */
  literalValue: string | number | boolean | null;
}

export interface CollectionHelperDecl {
  /** Property name (used for method naming: load_<name>, save_<name>) */
  propertyName: string;
  /** Element type name (the type being loaded/saved) */
  elementTypeName: TypeName;
  /** Element dict keys (excluding "name" — used for shorthand detection); `@encodedName` JSON keys when declared */
  innerFields: string[];
  /** Element dict key populated by scalar @coerce shorthand, when declared. */
  coercionProperty?: string | null;
  /** Immediate-scalar entry expansion declared via `@entryShorthand`, when present. */
  entryShorthand?: EntryShorthandDecl | null;
  /** Whether the schema explicitly opts into a name-keyed map via Record<T> | Named<T>[] */
  hasNameProperty: boolean;
}

// ============================================================================
// FactoryDecl — factory method (reuses Expr IR)
// ============================================================================

/**
 * A factory method declaration.
 * The body is a pre-resolved Expr from the expression IR — emitters
 * visit it with their ExprVisitor to produce language-specific code.
 */
export interface FactoryDecl {
  /** Original factory name from @factory decorator */
  name: string;
  /** Parameter name → type string mapping */
  params: Record<string, string>;
  /** Pre-resolved expression tree for the factory body */
  body: Expr;
}

// ============================================================================
// MethodStubDecl — helper method stubs
// ============================================================================

/**
 * A method stub to be implemented in an extension module.
 * Generated as comments/trait stubs pointing users to implement these.
 * For protocol types, generates full interface method signatures.
 */
export interface MethodStubDecl {
  /** Method name */
  name: string;
  /** Return type as a string */
  returns: string;
  /** Human-readable description */
  description: string;
  /** Method parameters as ordered map of name → type string */
  params: Record<string, string>;
  /** Whether this method is optional (has a default implementation) */
  optional: boolean;
  /** Whether this method is synchronous (not wrapped in async/Promise/Task) */
  sync: boolean;
  /** Whether runtimes expose a synthetic native cancellation parameter */
  runtimeCancellable?: boolean;
  /** Whether the operation is atomic (metadata/documentation only) */
  atomic?: boolean;
  /** Whether failures are non-fatal (metadata/documentation only) */
  nonFatal?: boolean;
}

// ============================================================================
// WireDecl — provider-specific wire format conversion
// ============================================================================

/**
 * Specification for the toWire(provider) method.
 * Generated when at least one field on a type has knownAs mappings.
 * Maps camelCase field names to provider-specific wire names.
 */
export interface WireDecl {
  /** All known provider identifiers (e.g., ["openai", "anthropic"]) */
  providers: string[];
  /** Per-field wire name mappings */
  mappings: WireFieldMapping[];
  /**
   * True when any mapping places a field below the top level of a provider
   * payload. Emitters keep the flat key-rename code path when this is false so
   * models without nested mappings generate unchanged output.
   */
  nested?: boolean;
}

/**
 * A single field's wire name mappings across providers.
 */
export interface WireFieldMapping {
  /** Original field name (camelCase) */
  fieldName: string;
  /**
   * Canonical dict key the field is saved under when `@encodedName` renames it;
   * `@knownAs` maps this canonical key to the provider key. Absent otherwise.
   */
  serializedName?: string;
  /** Category of the field (for serialization) */
  category: PropertyCategory;
  /** Whether the field is optional */
  isOptional: boolean;
  /** Parent type name (for collection helpers) */
  parentTypeName: string;
  /** Provider → wire field name map (the top-level key for nested paths) */
  wireNames: Record<string, string>;
  /** Provider → nested wire path, only for providers whose path has 2+ segments */
  wirePaths?: Record<string, string[]>;
}

/**
 * The full wire path of a mapping for a provider: its nested path when one was
 * declared, else the single flat wire name.
 */
export function wirePathFor(
  mapping: Pick<WireFieldMapping, "wireNames" | "wirePaths">,
  provider: string,
): string[] {
  return mapping.wirePaths?.[provider] ?? [mapping.wireNames[provider]];
}

/** Provider → full wire path for every provider the mapping declares. */
export function wirePathEntries(
  mapping: Pick<WireFieldMapping, "wireNames" | "wirePaths">,
): Array<[provider: string, path: string[]]> {
  return Object.keys(mapping.wireNames).map((provider) => [
    provider,
    wirePathFor(mapping, provider),
  ]);
}
