// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { A2UI_VERSION, A2uiComponentSchema, SUPERCLAW_A2UI_CATALOG_ID } from "../src/a2ui.ts";

/** A2UI v1.0 catalog, sharing the surface contract's component definitions. */
export function a2uiCatalog() {
  const components = Object.fromEntries(A2uiComponentSchema.options.map((schema) => {
    const json = z.toJSONSchema(schema, { target: "draft-2020-12" });
    delete json.$schema;
    // The official message envelope supplies id through ComponentCommon and closes the combined object.
    delete json.additionalProperties;
    delete json.properties.id;
    json.required = json.required.filter((name) => name !== "id");
    if (json.properties.child) {
      json.properties.child = { allOf: [{ $ref: "common_types.json#/$defs/ComponentId" }, json.properties.child] };
    }
    if (json.properties.children) {
      json.properties.children = { allOf: [{ $ref: "common_types.json#/$defs/ChildList" }, json.properties.children] };
    }
    return [schema.shape.component.value, json];
  }));

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: SUPERCLAW_A2UI_CATALOG_ID,
    catalogId: SUPERCLAW_A2UI_CATALOG_ID,
    protocolVersion: A2UI_VERSION,
    title: "SuperClaw A2UI display catalog",
    description: "Literal-only components for immutable cards, image carousels, and form snapshots.",
    components,
    functions: {},
    $defs: {
      anyComponent: { oneOf: Object.keys(components).map((name) => ({ $ref: `#/components/${name}` })) },
      anyFunction: { not: {} },
    },
  };
}
