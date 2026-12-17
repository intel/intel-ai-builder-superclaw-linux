// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import fixture from "../fixtures/a2ui/form.json";
import { A2uiFormActionInputSchema, A2uiFormSchema, A2uiSurfaceSchema, a2uiImageUrls, validateA2uiFormAction } from "./a2ui.js";

const form = A2uiFormSchema.parse(fixture[0]!.createSurface.components[0]);
const input = { kind: "a2ui_form_action", surface_id: "review_selection", action_id: "apply",
  values: { title: "A new title", layout: "list", images: ["sample-2"] } };

describe("A2UI Form", () => {
  it("validates a generic surface without enrolling previews for image metadata", () => {
    expect(a2uiImageUrls(A2uiSurfaceSchema.parse(fixture))).toEqual(new Set());
  });

  it.each([
    { fields: [...form.fields, form.fields[0]] },
    { actions: [form.actions[0], form.actions[0]] },
    { actions: [{ ...form.actions[0], fields: ["title", "title"] }] },
    { actions: [{ ...form.actions[0], fields: ["collection"] }] },
    { actions: [{ ...form.actions[1], fields: ["title"] }] },
    { actions: [{ ...form.actions[0], url: "https://example.invalid" }] },
    { fields: [{ ...form.fields[2], value: "unknown" }] },
    { fields: [{ ...form.fields[2], options: [{ label: "One", value: "grid" }, { label: "Two", value: "grid" }] }] },
    { fields: [{ ...form.fields[3], items: [{ id: "same", label: "One" }, { id: "same", label: "Two" }] }] },
  ])("rejects invalid snapshots %#", (change) => {
    expect(A2uiFormSchema.safeParse({ ...form, ...change }).success).toBe(false);
  });

  it("accepts exactly the declared editable fields with valid values", () => {
    expect(validateA2uiFormAction(form, A2uiFormActionInputSchema.parse(input))).toBe(true);
    expect(A2uiFormActionInputSchema.safeParse({ ...input, task_id: "untrusted" }).success).toBe(false);
  });

  it.each([
    { action_id: "cancel", values: {} },
    { values: { title: "Title", layout: "grid" } },
    { values: { ...input.values, collection: "Readonly" } },
    { values: { ...input.values, layout: "unknown" } },
    { values: { ...input.values, images: ["https://example.invalid/image"] } },
    { values: { ...input.values, images: ["sample-2", "sample-2"] } },
  ])("rejects invalid submissions %#", (change) => {
    expect(validateA2uiFormAction(form, A2uiFormActionInputSchema.parse({ ...input, ...change }))).toBe(false);
  });
});
