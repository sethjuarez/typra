import "@typra/emitter";

namespace Typra.Fixtures.Features.NestedWire;

@serializable
model Root {
  options: NestedOptions;
}

// A path array maps a canonical field to a nested wire location. Sibling paths share
// their parent object, single-segment names keep the flat behavior, and each segment
// is a literal key (dots are not separators).
@@knownAs(NestedOptions.level, "alpha", #["tuning", "level"]);
@@knownAs(NestedOptions.level, "beta", "level");
@@knownAs(NestedOptions.detail, "alpha", #["tuning", "detail"]);
@@knownAs(NestedOptions.limit, "alpha", "max_items");
@@knownAs(NestedOptions.limit, "beta", #["limits", "window", "max"]);
@@knownAs(NestedOptions.label, "alpha", #["x.y", "label"]);
model NestedOptions {
  level?: string;
  detail?: string;
  limit?: int32;
  label?: string;
}
