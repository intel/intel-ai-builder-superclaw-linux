// SPDX-License-Identifier: Apache-2.0
export interface AdmissionGate {
  enter(): Promise<() => void>;
}

export class AdmissionError extends Error {
  readonly code = "model_settings_unavailable";
  constructor() { super("Model settings are not synchronized; inspect Runtime status"); }
}

export class ReloadAdmissionError extends Error {
  readonly code = "agent_reloading";
  constructor() { super("Agent reload is pending or unavailable; inspect Runtime reload status"); }
}
