import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ProductProfileDescriptorSchema, ProductProfileFeatureFlagsSchema } from "../product-profile.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const GEN_JSON = join(HERE, "..", "..", "..", "generated", "json-schema");
const GEN_PYTHON = join(HERE, "..", "..", "..", "generated", "python", "contracts");

// These files must exist after `pnpm contracts:gen` runs (Step 5).
const EXPECTED = ["product-profile-descriptor.json"];

/** Retired desktop contracts that must be absent from generated bindings. */
const RETIRED_DESKTOP = [
  "model-binding-activation-operation",
  "model-binding-activation-request",
  "model-binding-activation-cancellation",
  "model-binding-activation-active-response",
  "app-capability-profile",
  "profile-snapshot",
  "app-readiness",
] as const;

/** Shapes left without a producer by the legacy single-instance router's removal. */
const RETIRED_UNPRODUCED = [
  "context-windows-response",
  "embedder-status",
  "ledger-row",
  "local-ctx-size",
  "model-binding-state",
  "prepared-model-binding",
  "primary-bundle",
  "primary-bundle-state",
  "primary-bundle-prepare-request",
  "primary-bundle-prepare-response",
  "primary-bundle-commit-request",
  "primary-bundle-commit-response",
  "primary-bundle-abort-request",
  "primary-bundle-abort-response",
  "primary-bundle-lifecycle-readback",
  "router-secrets",
] as const;

/** Shapes that must stay out of the generated contracts. */
const RETIRED_STANDALONE = [
  "perf-weight",
  "perf-weight-update",
  "file-protection-mode-state",
  "outcome",
  "model-bundle",
  "pending-bundle-state",
  "model-binding",
  "product-profile-runtime-status",
  "runtime-deployment-spec",
  "runtime-instance-evidence",
  "budget-table",
  "budget-overrides",
  "instance-env",
  "instance-manifest",
  "instance-readiness",
  "instance-event",
  "listening-line",
  "stage-line",
  "runtime-env",
  "context-decision",
  "context-decision-error-body",
] as const;

describe("generated capability JSON Schema inventory", () => {
  for (const name of EXPECTED) {
    it(`emits ${name} with a title`, () => {
      const json = JSON.parse(readFileSync(join(GEN_JSON, name), "utf8"));
      expect(typeof json.title).toBe("string");
      expect(json.title.length).toBeGreaterThan(0);
    });
  }

  it("does not emit the retired Runtime Profile apply request", () => {
    expect(existsSync(join(GEN_JSON, "runtime-profile-control-apply-request.json"))).toBe(false);
  });

  it("does not emit the retired desired Runtime bootstrap", () => {
    expect(existsSync(join(GEN_JSON, "desired-runtime-bootstrap.json"))).toBe(false);
  });

  it("does not emit retired Runtime admission or activity contracts", () => {
    expect(existsSync(join(GEN_JSON, "runtime-admission-lease.json"))).toBe(false);
    expect(existsSync(join(GEN_JSON, "runtime-activity.json"))).toBe(false);
  });

  it("does not emit retired App-facing Primary Bundle switch contracts", () => {
    expect(existsSync(join(GEN_JSON, "primary-bundle-switch.json"))).toBe(false);
    expect(existsSync(join(GEN_JSON, "bundle-transition-operation.json"))).toBe(false);
    expect(existsSync(join(GEN_JSON, "primary-bundle-switch-request.json"))).toBe(false);
    expect(existsSync(join(GEN_JSON, "primary-bundle-switch-cancellation.json"))).toBe(false);
  });

  it("does not emit the retired startup-resume contract", () => {
    expect(existsSync(join(GEN_JSON, "model-binding-activation-startup-resume-response.json"))).toBe(false);
  });

  it("does not emit retired desktop contracts", () => {
    for (const name of RETIRED_DESKTOP) expect(existsSync(join(GEN_JSON, `${name}.json`)), name).toBe(false);
  });

  it("does not emit shapes no component produces", () => {
    for (const name of RETIRED_UNPRODUCED) expect(existsSync(join(GEN_JSON, `${name}.json`)), name).toBe(false);
  });

  it("does not emit the shapes without a consumer", () => {
    for (const name of RETIRED_STANDALONE) expect(existsSync(join(GEN_JSON, `${name}.json`)), name).toBe(false);
  });

  it("freezes the Product Profile descriptor schema version at 1", () => {
    const schema = JSON.parse(readFileSync(join(GEN_JSON, "product-profile-descriptor.json"), "utf8"));
    expect(JSON.stringify(schema)).toContain('"schema_version":{"const":1');
  });
});

describe("generated capability Python inventory", () => {
  it("emits every registered capability binding", () => {
    const generated = new Set(readdirSync(GEN_PYTHON));
    for (const name of EXPECTED) {
      expect(generated.has(name.replaceAll("-", "_").replace(".json", ".py"))).toBe(true);
    }
  });

  it("exports generated modules from the package inventory", () => {
    const generated = new Set(readdirSync(GEN_PYTHON));
    const init = readFileSync(join(GEN_PYTHON, "__init__.py"), "utf8");
    for (const name of [...RETIRED_DESKTOP, ...RETIRED_UNPRODUCED, ...RETIRED_STANDALONE]) {
      const module = name.replaceAll("-", "_");
      expect(init, module).not.toContain(`"${module}"`);
      expect(generated.has(`${module}.py`), module).toBe(false);
    }
    expect(init).not.toContain('"model_binding_activation_startup_resume_response"');
    expect(init).not.toContain('"runtime_profile_control_apply_request"');
    expect(init).not.toContain('"desired_runtime_bootstrap"');
    expect(init).not.toContain('"primary_bundle_switch"');
    expect(init).not.toContain('"bundle_transition_operation"');
    expect(init).toContain('"product_profile_descriptor"');
    expect(generated.has("runtime_profile_control_apply_request.py")).toBe(false);
    expect(generated.has("desired_runtime_bootstrap.py")).toBe(false);
    expect(generated.has("runtime_admission_lease.py")).toBe(false);
    expect(generated.has("runtime_activity.py")).toBe(false);
    expect(generated.has("model_binding_activation_startup_resume_response.py")).toBe(false);
  });

  it("freezes the Product Profile descriptor Pydantic schema version at Literal 1", () => {
    expect(readFileSync(join(GEN_PYTHON, "product_profile_descriptor.py"), "utf8")).toContain("schema_version: Literal[1]");
  });

  it("keeps the generated Product Profile descriptor binding strict", () => {
    const valid = ProductProfileDescriptorSchema.parse({
      schema_version: 1,
      profile: "lite",
      display_name: "Lite",
      description: "d",
      required_sidecars: [],
      feature_flags: Object.fromEntries(Object.keys(ProductProfileFeatureFlagsSchema.shape).map((flag) => [flag, false])),
    });
    const script = [
      "import json, sys",
      "from pydantic import ValidationError",
      "from product_profile_descriptor import ProductProfileDescriptor",
      "valid = json.loads(sys.argv[1])",
      "ProductProfileDescriptor.model_validate(valid)",
      "for invalid in [{**valid, 'schema_version': 2}, {**valid, 'extra': True}]:",
      "    try:",
      "        ProductProfileDescriptor.model_validate(invalid)",
      "    except ValidationError:",
      "        pass",
      "    else:",
      "        raise AssertionError(f'ProductProfileDescriptor accepted {invalid}')",
    ].join("\n");
    expect(() => execFileSync("uv", ["run", "--no-project", "--with", "pydantic", "python", "-c", script, JSON.stringify(valid)], { cwd: GEN_PYTHON })).not.toThrow();
  });

});
