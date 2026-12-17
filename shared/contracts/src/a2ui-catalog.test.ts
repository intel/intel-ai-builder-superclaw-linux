// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import card from "../fixtures/a2ui/card.json";
import carousel from "../fixtures/a2ui/carousel.json";
import uuidCarousel from "../fixtures/a2ui/uuid-carousel.json";
import form from "../fixtures/a2ui/form.json";
import catalog from "../generated/a2ui/superclaw-catalog-v1.json";
import common from "../vendor/a2ui/v1_0/common_types.json";
import definition from "../vendor/a2ui/v1_0/catalog_definition.json";
import envelope from "../vendor/a2ui/v1_0/agent_to_renderer.json";
import { A2UI_VERSION, A2uiComponentSchema, SUPERCLAW_A2UI_CATALOG_ID } from "./a2ui.js";

const catalogKey = "https://a2ui.org/specification/v1_0/catalog.json";
const hasDeliveryGuide = existsSync(new URL("../../../deploy/userguide/", import.meta.url));

function catalogValidator(): Ajv2020 {
  // Catalog keywords are not JSON Schema keywords (the official Basic Catalog also needs strict: false).
  const ajv = new Ajv2020({ strict: false });
  ajv.addSchema(common);
  // Give only the validation copy a resolvable base: Ajv cannot resolve relative files against a URN.
  // The delivered catalog retains its URN $id, catalogId and all of its relative references.
  ajv.addSchema({ ...catalog, $id: catalogKey }, catalogKey);
  return ajv;
}

describe("A2UI v1.0 component catalog", () => {
  it("passes the official catalog definition schema", () => {
    const ajv = new Ajv2020({ strict: false });
    ajv.addSchema(common);
    const validate = ajv.compile(definition);
    expect(validate(catalog), JSON.stringify(validate.errors)).toBe(true);
    expect(catalog).toMatchObject({
      $id: SUPERCLAW_A2UI_CATALOG_ID,
      catalogId: SUPERCLAW_A2UI_CATALOG_ID,
      protocolVersion: A2UI_VERSION,
      functions: {},
      $defs: { anyFunction: { not: {} } },
    });
  });

  it("compiles with only common types and accepts every fixture component with or without id", () => {
    const validate = catalogValidator().compile({ $ref: `${catalogKey}#/$defs/anyComponent` });
    for (const message of [...card, ...carousel, ...uuidCarousel, ...form]) {
      for (const component of message.createSurface.components) {
        expect(validate(component), JSON.stringify(validate.errors)).toBe(true);
        const { id, ...properties } = component;
        expect(validate(properties), JSON.stringify(validate.errors)).toBe(true);
      }
    }
  });

  it.each([
    { id: "root", component: "Unknown" },
    { id: "root", component: "Image", url: 42 },
  ])("rejects unsupported component data %#", (component) => {
    const validate = catalogValidator().compile({ $ref: `${catalogKey}#/$defs/anyComponent` });
    expect(validate(component)).toBe(false);
  });

  it("accepts a customer FID as an opaque Image reference", () => {
    const validate = catalogValidator().compile({ $ref: `${catalogKey}#/$defs/anyComponent` });
    expect(validate({ id: "root", component: "Image", url: "asset:test-fid" }), JSON.stringify(validate.errors)).toBe(true);
  });

  it("an older component set rejects Form without changing the independent text summary", () => {
    const ajv = catalogValidator();
    const legacy = ajv.compile({ oneOf: Object.keys(catalog.components).filter((component) => component !== "Form")
      .map((component) => ({ $ref: `${catalogKey}#/components/${component}` })) });
    const tool = { output: "Review selection", a2ui: form };
    expect(tool.a2ui[0]!.createSurface.components.every((component) => legacy(component))).toBe(false);
    expect(tool.output).toBe("Review selection");
  });

  it("validates fixture messages through the official envelope with catalog.json mapped", () => {
    const validate = catalogValidator().compile(envelope);
    for (const message of [...card, ...carousel, ...uuidCarousel, ...form]) {
      expect(validate(message), JSON.stringify(validate.errors)).toBe(true);
    }
  });

  it.each([
    ["extra message property", { ...card[0], extra: true }],
    ["extra surface property", { ...card[0], createSurface: { ...card[0].createSurface, extra: true } }],
    ["extra component property", { ...card[0], createSurface: { ...card[0].createSurface,
      components: card[0].createSurface.components.map((component) => ({ ...component, extra: true })) } }],
    ["version v1.0", { ...card[0], version: "v1.0" }],
  ])("rejects %s through the official envelope", (_name, message) => {
    const validate = catalogValidator().compile(envelope);
    expect(validate(message)).toBe(false);
  });

  it("exposes exactly the contract's components without restricting child component types", () => {
    expect(Object.keys(catalog.components).sort()).toEqual(
      A2uiComponentSchema.options.map((schema) => schema.shape.component.value).sort(),
    );
    for (const component of Object.values(catalog.components)) {
      expect(component).not.toHaveProperty("allowedChildren");
    }
    // Keep references portable for the SDK's catalog loader as well as JSON Schema validators.
    const references = [...JSON.stringify(catalog).matchAll(/"\$ref":"([^"]+)"/g)].map((match) => match[1]);
    expect(references.length).toBeGreaterThan(0);
    for (const reference of references) expect(reference).toMatch(/^(#\/|common_types\.json#\/)/);
  });

  it.skipIf(!hasDeliveryGuide)("delivers a byte-identical copy of the generated catalog", () => {
    const generated = readFileSync(new URL("../generated/a2ui/superclaw-catalog-v1.json", import.meta.url), "utf8");
    const delivered = readFileSync(new URL("../../../deploy/userguide/superclaw_a2ui_catalog.json", import.meta.url), "utf8");
    expect(delivered).toBe(generated);
  });
});
