// Nested wire paths: `@knownAs(field, provider, #["a", "b"])` maps a canonical field to a
// nested location in that provider's wire shape. These tests cover path-conflict detection,
// decorator diagnostics, the guarantee that flat-only models emit unchanged wire code, and
// native round trips through the generated `toWire` / `fromWire` in every target.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { detectWirePathConflicts } from "../src/ir/lower.js";
import {
  buildCSharp,
  buildGo,
  buildJava,
  buildPython,
  buildRust,
  buildSwift,
  buildTypeScript,
  generate,
  packageRoot,
  readSources,
  removeDir,
  scratchDir,
  toolAvailable,
} from "./native-probe.js";

const FIXTURE = path.join(
  packageRoot,
  "fixtures",
  "features",
  "nested-wire",
  "main.tsp",
);
// Flat-only mappings (the shape every existing consumer uses).
const FLAT_SPEC = [
  'import "@typra/emitter";',
  "",
  "namespace Probe;",
  "",
  "@serializable",
  "model Root { options: Opts; }",
  "",
  '@@knownAs(Opts.maxTokens, "openai", "max_completion_tokens");',
  '@@knownAs(Opts.maxTokens, "anthropic", "max_tokens");',
  "model Opts { maxTokens?: int32; temperature?: float32; }",
  "",
].join("\n");
const ROOT = "Typra.Fixtures.Features.NestedWire.Root";
const TARGETS = [
  "typescript",
  "python",
  "go",
  "csharp",
  "java",
  "rust",
  "swift",
];

// Canonical values used by every native probe.
const CANONICAL = { level: "high", detail: "auto", limit: 5, label: "L" };
const ALPHA_WIRE = {
  tuning: { level: "high", detail: "auto" },
  max_items: 5,
  "x.y": { label: "L" },
};
const BETA_WIRE = { level: "high", limits: { window: { max: 5 } } };
// fromWire input with an unmapped sibling inside a mapped container and a passthrough key.
const ALPHA_INPUT = {
  tuning: { level: "high", detail: "auto", extra: 1 },
  max_items: 5,
  "x.y": { label: "L" },
};

const INLINE_PREFIX = [
  'import "@typra/emitter";',
  "",
  "namespace Probe;",
  "",
  "@serializable",
  "model Root { options: Opts; }",
  "",
];

function assertGenerationFails(lines: string[], pattern: RegExp): void {
  const root = scratchDir("nested-wire-diag");
  try {
    assert.throws(
      () =>
        generate(root, [...INLINE_PREFIX, ...lines, ""].join("\n"), "Probe.Root", [
          "typescript",
        ]),
      pattern,
    );
  } finally {
    removeDir(root);
  }
}

describe("nested wire paths: conflict detection", () => {
  it("allows sibling paths under a shared container", () => {
    assert.deepEqual(
      detectWirePathConflicts([
        { fieldName: "level", wirePaths: { alpha: ["tuning", "level"] } },
        { fieldName: "detail", wirePaths: { alpha: ["tuning", "detail"] } },
      ]),
      [],
    );
  });

  it("reports equal nested paths", () => {
    const conflicts = detectWirePathConflicts([
      { fieldName: "a", wirePaths: { alpha: ["x", "y"] } },
      { fieldName: "b", wirePaths: { alpha: ["x", "y"] } },
    ]);
    assert.equal(conflicts.length, 1);
    assert.deepEqual(conflicts[0].fields, ["a", "b"]);
    assert.equal(conflicts[0].provider, "alpha");
  });

  it("reports a path that is a prefix of another", () => {
    const conflicts = detectWirePathConflicts([
      { fieldName: "a", wirePaths: { alpha: ["x"] } },
      { fieldName: "b", wirePaths: { alpha: ["x", "y"] } },
    ]);
    assert.equal(conflicts.length, 1);
    assert.deepEqual(conflicts[0].paths, [["x"], ["x", "y"]]);
  });

  it("ignores overlaps across different providers and flat-vs-flat pairs", () => {
    assert.deepEqual(
      detectWirePathConflicts([
        { fieldName: "a", wirePaths: { alpha: ["x", "y"], beta: ["same"] } },
        { fieldName: "b", wirePaths: { gamma: ["x", "y"], beta: ["same"] } },
      ]),
      [],
    );
  });
});

describe("nested wire paths: diagnostics", () => {
  it("rejects an empty path", () => {
    assertGenerationFails(
      ['@@knownAs(Opts.a, "alpha", #[]);', "model Opts { a?: string; }"],
      /typra-emitter-invalid-wire-path/,
    );
  });

  it("rejects an empty segment", () => {
    assertGenerationFails(
      ['@@knownAs(Opts.a, "alpha", #["x", ""]);', "model Opts { a?: string; }"],
      /typra-emitter-invalid-wire-path/,
    );
  });

  it("rejects overlapping paths with the wire-collision diagnostic", () => {
    assertGenerationFails(
      [
        '@@knownAs(Opts.a, "alpha", "x");',
        '@@knownAs(Opts.b, "alpha", #["x", "y"]);',
        "model Opts { a?: string; b?: string; }",
      ],
      /typra-emitter-wire-collision/,
    );
  });
});

describe("nested wire paths: flat models are unchanged", () => {
  let root = "";
  let out = "";

  before(() => {
    root = scratchDir("nested-wire-flat");
    out = generate(root, FLAT_SPEC, "Probe.Root", TARGETS);
  });

  after(() => removeDir(root));

  it("emits no nested-path helpers for flat-only mappings", () => {
    const nestedMarkers: Record<string, [string, RegExp]> = {
      typescript: [".ts", /Record<string, string\[\]>/],
      python: [".py", /dict\[str, dict\[str, list\[str\]\]\]|_take_wire_path|_set_wire_path/],
      go: [".go", /map\[string\]map\[string\]\[\]string/],
      csharp: [".cs", /Dictionary<string, string\[\]>/],
      java: [".java", /takeWirePath/],
      rust: [".rs", /&\[&str\]\)\]\)\]/],
      swift: [".swift", /setWirePath|takeWirePath/],
    };
    for (const [target, [extension, marker]] of Object.entries(nestedMarkers)) {
      const code = readSources(path.join(out, target), extension);
      assert.match(code, /max_completion_tokens/, `${target} keeps flat wire names`);
      assert.doesNotMatch(code, marker, `${target} must not emit nested helpers`);
    }
  });
});

describe("nested wire paths: native round trips", () => {
  let root = "";
  let out = "";

  before(() => {
    root = scratchDir("nested-wire");
    out = generate(root, FIXTURE, ROOT, TARGETS);
  });

  after(() => removeDir(root));

  it("emits path maps in every target", () => {
    const code = (target: string, extension: string): string =>
      readSources(path.join(out, target), extension);
    assert.match(code("typescript", ".ts"), /alpha: \["tuning", "level"\]/);
    assert.match(code("python", ".py"), /"alpha": \["tuning", "level"\]/);
    assert.match(code("go", ".go"), /"alpha":\s*\{"tuning", "level"\}/);
    assert.match(code("csharp", ".cs"), /\["alpha"\] = new\[\] \{ "tuning", "level" \}/);
    assert.match(code("java", ".java"), /new String\[\] \{ "tuning", "level" \}/);
    assert.match(code("rust", ".rs"), /\("alpha", &\["tuning", "level"\]\)/);
    assert.match(code("swift", ".swift"), /\["tuning", "level"\]/);
  });

  it("round-trips in TypeScript", () => {
    const output = buildTypeScript(
      path.join(out, "typescript"),
      [
        'const assert = require("node:assert/strict");',
        'const { NestedOptions } = require("./index.js");',
        `const opts = NestedOptions.load(${JSON.stringify(CANONICAL)});`,
        `assert.deepEqual(opts.toWire("alpha"), ${JSON.stringify(ALPHA_WIRE)});`,
        `assert.deepEqual(opts.toWire("beta"), ${JSON.stringify(BETA_WIRE)});`,
        `const input = ${JSON.stringify(ALPHA_INPUT)};`,
        "const snapshot = JSON.stringify(input);",
        'const back = NestedOptions.fromWire("alpha", input);',
        "assert.equal(JSON.stringify(input), snapshot);",
        `assert.deepEqual([back.level, back.detail, back.limit, back.label], ["high", "auto", 5, "L"]);`,
        `const beta = NestedOptions.fromWire("beta", ${JSON.stringify(BETA_WIRE)});`,
        "assert.deepEqual([beta.level, beta.limit], [\"high\", 5]);",
        'console.log("ts-nested-ok");',
        "",
      ].join("\n"),
    );
    assert.match(output, /ts-nested-ok/);
  });

  it("round-trips in Python", (t) => {
    if (!toolAvailable("uv")) return t.skip("uv not available");
    const output = buildPython(
      path.join(out, "python"),
      [
        "import copy, json",
        "from probe_model import NestedOptions",
        `opts = NestedOptions.load(json.loads(${JSON.stringify(JSON.stringify(CANONICAL))}))`,
        `assert opts.to_wire("alpha") == json.loads(${JSON.stringify(JSON.stringify(ALPHA_WIRE))}), opts.to_wire("alpha")`,
        `assert opts.to_wire("beta") == json.loads(${JSON.stringify(JSON.stringify(BETA_WIRE))}), opts.to_wire("beta")`,
        `data = json.loads(${JSON.stringify(JSON.stringify(ALPHA_INPUT))})`,
        "snapshot = copy.deepcopy(data)",
        'back = NestedOptions.from_wire("alpha", data)',
        "assert data == snapshot, data",
        'assert (back.level, back.detail, back.limit, back.label) == ("high", "auto", 5, "L"), vars(back)',
        `beta = NestedOptions.from_wire("beta", json.loads(${JSON.stringify(JSON.stringify(BETA_WIRE))}))`,
        'assert (beta.level, beta.limit) == ("high", 5), vars(beta)',
        'print("py-nested-ok")',
        "",
      ].join("\n"),
    );
    assert.match(output, /py-nested-ok/);
  });

  it("round-trips in Go", (t) => {
    if (!toolAvailable("go", ["version"])) return t.skip("go not available");
    buildGo(
      path.join(out, "go"),
      [
        'import (\n\t"encoding/json"\n\t"reflect"\n\t"testing"\n)',
        "",
        "func norm(t *testing.T, v interface{}) interface{} {",
        "\tb, err := json.Marshal(v)",
        "\tif err != nil {",
        "\t\tt.Fatal(err)",
        "\t}",
        "\tvar out interface{}",
        "\t_ = json.Unmarshal(b, &out)",
        "\treturn out",
        "}",
        "",
        "func parse(s string) map[string]interface{} {",
        "\tvar out map[string]interface{}",
        "\t_ = json.Unmarshal([]byte(s), &out)",
        "\treturn out",
        "}",
        "",
        "func TestNestedWire(t *testing.T) {",
        "\tlevel, detail, label := \"high\", \"auto\", \"L\"",
        "\tlimit := int32(5)",
        "\topts := NestedOptions{Level: &level, Detail: &detail, Limit: &limit, Label: &label}",
        `\tif got, want := norm(t, opts.ToWire("alpha")), norm(t, parse(${JSON.stringify(JSON.stringify(ALPHA_WIRE))})); !reflect.DeepEqual(got, want) {`,
        '\t\tt.Fatalf("alpha => %v", got)',
        "\t}",
        `\tif got, want := norm(t, opts.ToWire("beta")), norm(t, parse(${JSON.stringify(JSON.stringify(BETA_WIRE))})); !reflect.DeepEqual(got, want) {`,
        '\t\tt.Fatalf("beta => %v", got)',
        "\t}",
        `\tinput := parse(${JSON.stringify(JSON.stringify(ALPHA_INPUT))})`,
        "\tsnapshot := norm(t, input)",
        '\tback, err := NestedOptionsFromWire("alpha", input, nil)',
        "\tif err != nil {",
        "\t\tt.Fatal(err)",
        "\t}",
        "\tif !reflect.DeepEqual(norm(t, input), snapshot) {",
        '\t\tt.Fatalf("input mutated: %v", input)',
        "\t}",
        '\tif back.Level == nil || *back.Level != "high" || back.Detail == nil || *back.Detail != "auto" || back.Limit == nil || *back.Limit != 5 || back.Label == nil || *back.Label != "L" {',
        '\t\tt.Fatalf("fromWire => %+v", back)',
        "\t}",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("round-trips in C#", (t) => {
    if (!toolAvailable("dotnet")) return t.skip("dotnet not available");
    const output = buildCSharp(
      path.join(out, "csharp"),
      [
        "using System.Text.Json;",
        "using System.Text.Json.Nodes;",
        "using Typra.Fixtures.Features.NestedWire;",
        "",
        "static bool Same(object? actual, string expected) =>",
        "    JsonNode.DeepEquals(JsonNode.Parse(JsonSerializer.Serialize(actual)), JsonNode.Parse(expected));",
        "",
        'var opts = new NestedOptions { Level = "high", Detail = "auto", Limit = 5, Label = "L" };',
        `if (!Same(opts.ToWire("alpha"), ${JSON.stringify(JSON.stringify(ALPHA_WIRE))})) throw new Exception("alpha " + JsonSerializer.Serialize(opts.ToWire("alpha")));`,
        `if (!Same(opts.ToWire("beta"), ${JSON.stringify(JSON.stringify(BETA_WIRE))})) throw new Exception("beta " + JsonSerializer.Serialize(opts.ToWire("beta")));`,
        "var input = new Dictionary<string, object?> {",
        '    ["tuning"] = new Dictionary<string, object?> { ["level"] = "high", ["detail"] = "auto", ["extra"] = 1 },',
        '    ["max_items"] = 5,',
        '    ["x.y"] = new Dictionary<string, object?> { ["label"] = "L" },',
        "};",
        "var snapshot = JsonSerializer.Serialize(input);",
        'var back = NestedOptions.FromWire("alpha", input);',
        'if (JsonSerializer.Serialize(input) != snapshot) throw new Exception("input mutated");',
        'if (back.Level != "high" || back.Detail != "auto" || back.Limit != 5 || back.Label != "L")',
        '    throw new Exception("fromWire " + JsonSerializer.Serialize(back.Save()));',
        'Console.WriteLine("cs-nested-ok");',
        "",
      ].join("\n"),
    );
    assert.match(output, /cs-nested-ok/);
  });

  it("round-trips in Java", (t) => {
    if (!toolAvailable("javac", ["-version"])) return t.skip("javac not available");
    const output = buildJava(
      path.join(out, "java"),
      [
        "import java.util.*;",
        "import typra.fixtures.features.nestedwire.NestedOptions;",
        "",
        "public class Main {",
        "  static Map<String, Object> map(Object... kv) {",
        "    Map<String, Object> m = new LinkedHashMap<>();",
        "    for (int i = 0; i < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);",
        "    return m;",
        "  }",
        "  static void check(boolean ok, Object detail) {",
        "    if (!ok) throw new IllegalStateException(String.valueOf(detail));",
        "  }",
        "  public static void main(String[] args) {",
        "    NestedOptions opts = new NestedOptions();",
        '    opts.level = "high"; opts.detail = "auto"; opts.limit = 5; opts.label = "L";',
        '    Map<String, Object> alpha = opts.toWire("alpha");',
        '    check(alpha.equals(map("tuning", map("level", "high", "detail", "auto"), "max_items", 5, "x.y", map("label", "L"))), alpha);',
        '    Map<String, Object> beta = opts.toWire("beta");',
        '    check(beta.equals(map("level", "high", "limits", map("window", map("max", 5)))), beta);',
        '    Map<String, Object> input = map("tuning", map("level", "high", "detail", "auto", "extra", 1), "max_items", 5, "x.y", map("label", "L"));',
        "    String snapshot = input.toString();",
        '    NestedOptions back = NestedOptions.fromWire("alpha", input);',
        '    check(input.toString().equals(snapshot), "input mutated " + input);',
        '    check("high".equals(back.level) && "auto".equals(back.detail) && Integer.valueOf(5).equals(back.limit) && "L".equals(back.label), back.save(null));',
        '    System.out.println("java-nested-ok");',
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    assert.match(output, /java-nested-ok/);
  });

  it("round-trips in Rust", (t) => {
    if (!toolAvailable("cargo")) return t.skip("cargo not available");
    buildRust(
      path.join(out, "rust"),
      [
        "use probe::model::fixtures::features::nested_wire::NestedOptions;",
        "use probe::model::LoadContext;",
        "use serde_json::json;",
        "",
        "#[test]",
        "fn nested_wire_round_trip() {",
        `    let opts = NestedOptions::load_from_value(&json!(${JSON.stringify(CANONICAL)}), &LoadContext::default());`,
        `    assert_eq!(opts.to_wire("alpha"), json!(${JSON.stringify(ALPHA_WIRE)}));`,
        `    assert_eq!(opts.to_wire("beta"), json!(${JSON.stringify(BETA_WIRE)}));`,
        `    let input = json!(${JSON.stringify(ALPHA_INPUT)});`,
        "    let snapshot = input.clone();",
        '    let back = NestedOptions::from_wire("alpha", &input, &LoadContext::default());',
        "    assert_eq!(input, snapshot);",
        '    assert_eq!(back.level.as_deref(), Some("high"));',
        '    assert_eq!(back.detail.as_deref(), Some("auto"));',
        "    assert_eq!(back.limit, Some(5));",
        '    assert_eq!(back.label.as_deref(), Some("L"));',
        `    let beta = NestedOptions::from_wire("beta", &json!(${JSON.stringify(BETA_WIRE)}), &LoadContext::default());`,
        '    assert_eq!(beta.level.as_deref(), Some("high"));',
        "    assert_eq!(beta.limit, Some(5));",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("round-trips in Swift", (t) => {
    if (!toolAvailable("swift")) return t.skip("swift not available");
    const output = buildSwift(
      path.join(out, "swift"),
      [
        "import Foundation",
        "import MODULE",
        "",
        "func check(_ ok: Bool, _ detail: Any) {",
        '  if !ok { fatalError("\\(detail)") }',
        "}",
        "",
        "var opts = NestedOptions()",
        'opts.level = "high"; opts.detail = "auto"; opts.limit = 5; opts.label = "L"',
        'let alpha = try opts.toWire("alpha")',
        'let tuning = alpha["tuning"] as? [String: Any]',
        'check(tuning?["level"] as? String == "high" && tuning?["detail"] as? String == "auto", alpha)',
        'check((alpha["x.y"] as? [String: Any])?["label"] as? String == "L", alpha)',
        'check(alpha["max_items"] != nil && alpha.count == 3, alpha)',
        'let beta = try opts.toWire("beta")',
        'let window = (beta["limits"] as? [String: Any])?["window"] as? [String: Any]',
        'check(beta["level"] as? String == "high" && window?["max"] != nil && beta.count == 2, beta)',
        'let input: [String: Any] = ["tuning": ["level": "high", "detail": "auto", "extra": 1], "max_items": 5, "x.y": ["label": "L"]]',
        'let back = try NestedOptions.fromWire("alpha", input)',
        'check((input["tuning"] as? [String: Any])?.count == 3, input)',
        'check(back.level == "high" && back.detail == "auto" && back.limit == 5 && back.label == "L", back)',
        'print("swift-nested-ok")',
        "",
      ].join("\n"),
    );
    assert.match(output, /swift-nested-ok/);
  });
});
