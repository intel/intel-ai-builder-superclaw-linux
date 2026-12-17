// SPDX-License-Identifier: Apache-2.0
// No lookaround: generated Pydantic models must accept these patterns too.
const NAME = String.raw`[^/\\\x00-\x1f\x7f]`;
export const WORKSPACE_PATH_SEGMENT = String.raw`(?:[^/\\\x00-\x1f\x7f.]${NAME}*|\.[^/\\\x00-\x1f\x7f.]${NAME}*|\.\.${NAME}+)`;
export const WORKSPACE_PATH_PATTERN = `^${WORKSPACE_PATH_SEGMENT}(?:/${WORKSPACE_PATH_SEGMENT})*$`;
