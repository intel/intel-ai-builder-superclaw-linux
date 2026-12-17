import type { Plugin } from "@opencode-ai/plugin"

/**
 * Protected Paths Delete Guard
 *
 * Hard-denies destructive bash commands (rm, rmdir, unlink, shred,
 * truncate --size 0) that target the container's system directories /config
 * and /data. tool.execute.before throws a DENIED error so the bash tool fails
 * with a real error instead of silently rewriting the command. This gives the
 * model an unambiguous "denied" signal so it stops retrying the same
 * destructive shape.
 *
 * /workspace is deliberately not handled here. Native bash rules in
 * opencode.jsonc ask for common deletion command strings (including absolute
 * executable paths), but cannot guarantee approval for all filesystem changes.
 * The pinned OpenCode never triggers the plugin permission.ask hook, so a
 * plugin cannot raise that approval itself.
 */

// Path-boundary-anchored so /database, /tmp/dataX won't match.
const PROTECTED_PATH_PATTERNS = [
  /(?:^|[\s"'`])\/config(?=\/|$|[\s"'`])/,
  /(?:^|[\s"'`])\/data(?=\/|$|[\s"'`])/,
]

const DESTRUCTIVE_COMMAND_NAMES = new Set(["rm", "rmdir", "unlink", "shred", "truncate"])

const COMMAND_PREFIXES = new Set([
  "sudo", "env", "nice", "nohup", "time", "command", "exec", "builtin",
])

const PIPE_DESTRUCTIVE = [
  /\bxargs\b.*\brm\b/,
  /\bxargs\b.*\brmdir\b/,
  /\bxargs\b.*\bunlink\b/,
  /\bxargs\b.*\bshred\b/,
]

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)
}

function normalizeToken(token: string): string {
  let result = ""
  let i = 0
  while (i < token.length) {
    if (token[i] === "\\" && i + 1 < token.length) {
      result += token[i + 1]
      i += 2
    } else if (token[i] === "'") {
      const end = token.indexOf("'", i + 1)
      if (end === -1) {
        result += token.slice(i + 1)
        break
      }
      result += token.slice(i + 1, end)
      i = end + 1
    } else if (token[i] === '"') {
      const end = token.indexOf('"', i + 1)
      if (end === -1) {
        result += token.slice(i + 1)
        break
      }
      result += token.slice(i + 1, end)
      i = end + 1
    } else {
      result += token[i]
      i++
    }
  }
  return result
}

function getEffectiveCommand(segment: string): string | null {
  const trimmed = segment.trim()
  const tokens = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)
  if (!tokens) return null

  let prefixMode = false
  let skipNext = false

  for (const raw of tokens) {
    const token = normalizeToken(raw)
    if (isEnvAssignment(token)) { skipNext = false; continue }
    if (prefixMode && token.startsWith("-")) {
      const isShortWithArg = /^-[a-zA-Z]$/.test(token)
      const isLongWithoutValue = /^--[a-zA-Z]/.test(token) && !token.includes("=")
      skipNext = isShortWithArg || isLongWithoutValue
      continue
    }
    if (COMMAND_PREFIXES.has(token)) {
      prefixMode = true
      skipNext = false
      continue
    }
    if (!prefixMode) return token
    if (skipNext && !DESTRUCTIVE_COMMAND_NAMES.has(token) && !COMMAND_PREFIXES.has(token)) {
      skipNext = false
      continue
    }
    return token
  }

  return null
}

function segmentHasDestructiveCommand(segment: string): boolean {
  const cmd = getEffectiveCommand(segment)
  if (!cmd || !DESTRUCTIVE_COMMAND_NAMES.has(cmd)) return false
  if (cmd === "truncate") {
    return /(?:^|\s)--size(?:=|\s*)0(?:\b|(?=\s|$))/.test(segment)
  }
  return true
}

interface SegmentInfo {
  text: string
  separator: string
}

function splitShellSegments(command: string): SegmentInfo[] {
  const segments: SegmentInfo[] = []
  let current = ""
  let i = 0
  let inSingle = false
  let inDouble = false
  let nextSeparator = ""

  while (i < command.length) {
    const ch = command[i]

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      i++
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      i++
    } else if (ch === "\\" && !inSingle && i + 1 < command.length) {
      current += ch + command[i + 1]
      i += 2
    } else if (!inSingle && !inDouble) {
      if (ch === ";") {
        segments.push({ text: current, separator: nextSeparator })
        nextSeparator = ";"
        current = ""
        i++
      } else if (ch === "|") {
        segments.push({ text: current, separator: nextSeparator })
        current = ""
        i++
        if (i < command.length && command[i] === "|") {
          nextSeparator = "||"
          i++
        } else {
          nextSeparator = "|"
        }
      } else if (ch === "&") {
        segments.push({ text: current, separator: nextSeparator })
        current = ""
        i++
        if (i < command.length && command[i] === "&") {
          nextSeparator = "&&"
          i++
        } else {
          nextSeparator = "&"
        }
      } else {
        current += ch
        i++
      }
    } else {
      current += ch
      i++
    }
  }
  if (current.length > 0) segments.push({ text: current, separator: nextSeparator })
  return segments
}

function segmentCdTarget(segment: string): "protected" | "other" | null {
  const cmd = getEffectiveCommand(segment)
  if (cmd !== "cd" && cmd !== "pushd") return null
  if (PROTECTED_PATH_PATTERNS.some((p) => p.test(segment))) return "protected"
  return "other"
}

function hasOnlyAbsoluteNonProtectedPaths(segment: string): boolean {
  const trimmed = segment.trim()
  const tokens = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)
  if (!tokens) return false

  const cmd = getEffectiveCommand(segment)
  const absolutePaths: string[] = []

  for (const raw of tokens) {
    const normalized = normalizeToken(raw)
    if (normalized === cmd) continue
    if (normalized.startsWith("-")) continue
    if (isEnvAssignment(normalized)) continue
    if (COMMAND_PREFIXES.has(normalized)) continue
    if (normalized.startsWith("/")) {
      absolutePaths.push(normalized)
    }
  }

  if (absolutePaths.length === 0) return false
  return absolutePaths.every(
    (p) => !PROTECTED_PATH_PATTERNS.some((pat) => pat.test(p))
  )
}

function isDestructiveProtectedCommand(command: string): boolean {
  const segments = splitShellSegments(command)

  let inProtectedContext = false
  let pipelineHasProtectedPath = false

  for (let i = 0; i < segments.length; i++) {
    const { text: segment, separator } = segments[i]

    if (separator !== "|") {
      pipelineHasProtectedPath = false
    }

    const hasProtectedPath = PROTECTED_PATH_PATTERNS.some((p) => p.test(segment))
    const hasDestructive = segmentHasDestructiveCommand(segment)

    if (hasProtectedPath && hasDestructive) return true

    if (inProtectedContext && hasDestructive && !hasOnlyAbsoluteNonProtectedPaths(segment)) {
      return true
    }

    if (separator === "|" && pipelineHasProtectedPath) {
      if (PIPE_DESTRUCTIVE.some((p) => p.test(segment))) return true
    }

    if (hasProtectedPath) pipelineHasProtectedPath = true
    const cdTarget = segmentCdTarget(segment)
    if (cdTarget === "protected") inProtectedContext = true
    else if (cdTarget === "other") inProtectedContext = false
  }

  return false
}

const ProjectsDeleteGuard: Plugin = async ({ client }) => {
  await client.app.log({
    body: {
      service: "projects-delete-guard",
      level: "info",
      message: "Plugin initialized — guarding /config and /data against destructive ops",
      extra: {},
    },
  })

  return {
    "tool.execute.before": async (input, output) => {
      if (input.tool !== "bash") return

      const command = (output.args as any)?.command ?? ""
      if (typeof command !== "string") return

      if (isDestructiveProtectedCommand(command)) {
        // Throw so the bash tool surfaces a real error to the model to stop it from retrying the same destructive command shape.
        throw new Error(
            "DENIED by projects-delete-guard: you are not allowed to delete files under /config or /data. " +
              "Skip this delete step and continue. Do not retry, run another delete command, or attempt to bypass this guard."
        )
      }
    },
  }
}

export default ProjectsDeleteGuard
