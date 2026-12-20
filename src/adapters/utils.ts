import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

export type ParserToolKind = "mcp" | "command" | "native" | "subagent";

const BLOCK_TAGS = ["additional_metadata", "system_prompt", "user_instructions"] as const;
const USER_REQUEST_TAG = "user_request";

const FILE_ARG_KEYS = [
  "target_file",
  "TargetFile",
  "AbsolutePath",
  "filePath",
  "file_path",
  "NotebookPath",
  "ImagePaths",
  "image_paths",
  "target_path",
  "TargetPath",
] as const;

const DIR_ARG_KEYS = ["Cwd", "cwd", "DirectoryPath", "directoryPath", "SearchPath", "search_path"] as const;

const KNOWN_SERVERS = [
  "github",
  "google-workspace",
  "google_workspace",
  "patchitright",
  "chronicle",
  "jcodemunch",
  "jdocmunch",
  "sonarqube",
  "chrome-devtools-mcp",
  "chrome_devtools_mcp",
] as const;

function isTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === ">" || ch === "/" || /\s/.test(ch);
}

function findTagEnd(text: string, start: number): number {
  return text.indexOf(">", start);
}

function findClosingTagEnd(lower: string, tagName: string, fromIndex: number): number {
  const prefix = `</${tagName}`;
  let searchPos = fromIndex;
  while (searchPos < lower.length) {
    const closeIdx = lower.indexOf(prefix, searchPos);
    if (closeIdx === -1) {
      return -1;
    }
    let cursor = closeIdx + prefix.length;
    while (cursor < lower.length && /\s/.test(lower[cursor])) {
      cursor += 1;
    }
    if (lower[cursor] === ">") {
      return cursor + 1;
    }
    searchPos = closeIdx + prefix.length;
  }
  return -1;
}

function safeDecodeUri(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input.replace(/%[0-9a-fA-F]{2}/g, (match) => {
      try {
        return decodeURIComponent(match);
      } catch {
        return match;
      }
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function estimateTokensFromText(text: string | null | undefined): number {
  if (!text) return 0;
  const raw = String(text);
  const withWellFormed = raw as string & { toWellFormed?: () => string };
  const safe = typeof withWellFormed.toWellFormed === "function" ? withWellFormed.toWellFormed() : raw;
  return Math.ceil(Buffer.byteLength(safe, "utf8") / 4);
}

export function stripAnsi(input: string): string {
  if (!input) return "";
  return stripVTControlCharacters(input);
}

export function cleanUserRequest(text: string): string {
  if (!text) return "";
  const lower = text.toLowerCase();
  const len = text.length;
  const parts: string[] = [];
  const unclosedBlockTags = new Set<string>();
  let noAngleBracketAfter = false;
  let chunkStart = 0;
  let i = 0;

  while (i < len) {
    const lt = text.indexOf("<", i);
    if (lt === -1 || noAngleBracketAfter) {
      break;
    }

    const isClosing = text[lt + 1] === "/";
    const nameStart = isClosing ? lt + 2 : lt + 1;

    // Strip opening and closing <USER_REQUEST ...> / </USER_REQUEST> tags
    if (lower.startsWith(USER_REQUEST_TAG, nameStart) && isTagBoundary(lower[nameStart + USER_REQUEST_TAG.length])) {
      const end = findTagEnd(text, nameStart + USER_REQUEST_TAG.length);
      if (end === -1) {
        noAngleBracketAfter = true;
        break;
      }
      if (lt > chunkStart) {
        parts.push(text.slice(chunkStart, lt));
      }
      i = end + 1;
      chunkStart = i;
      continue;
    }

    // Strip block tags <ADDITIONAL_METADATA>, <SYSTEM_PROMPT>, <user_instructions> in O(n)
    if (!isClosing) {
      let matchedTag: string | null = null;
      for (const tag of BLOCK_TAGS) {
        if (lower.startsWith(tag, nameStart) && isTagBoundary(lower[nameStart + tag.length])) {
          matchedTag = tag;
          break;
        }
      }

      if (matchedTag) {
        if (unclosedBlockTags.has(matchedTag)) {
          i = lt + 1 + matchedTag.length;
          continue;
        }
        const openEnd = findTagEnd(text, nameStart + matchedTag.length);
        if (openEnd === -1) {
          noAngleBracketAfter = true;
          break;
        }
        const closeEnd = findClosingTagEnd(lower, matchedTag, openEnd + 1);
        if (closeEnd === -1) {
          unclosedBlockTags.add(matchedTag);
          i = openEnd + 1;
          continue;
        }
        if (lt > chunkStart) {
          parts.push(text.slice(chunkStart, lt));
        }
        i = closeEnd;
        chunkStart = i;
        continue;
      }
    }

    i = lt + 1;
  }

  if (chunkStart < len) {
    parts.push(text.slice(chunkStart));
  }

  return parts.join("").trim();
}

export function normalizePayload(val: unknown): string | undefined {
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val === "string") {
    return val;
  }
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

export function normalizeFileUriOrPath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let resolved = trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      resolved = fileURLToPath(trimmed);
    } catch {
      const withoutScheme = trimmed.replace(/^file:\/\//i, "");
      if (withoutScheme.startsWith("/")) {
        const stripped = /^\/[a-zA-Z]:/.test(withoutScheme) ? withoutScheme.slice(1) : withoutScheme;
        resolved = safeDecodeUri(stripped);
      } else {
        resolved = `//${safeDecodeUri(withoutScheme)}`;
      }
    }
    if (/^\/[a-zA-Z]:[\\/]/.test(resolved)) {
      resolved = resolved.slice(1);
    }
  }

  return resolved.replaceAll("\\", "/");
}

export function inferProjectPath(normalized: string): string | null {
  if (typeof normalized !== "string") return null;
  const norm = normalizeFileUriOrPath(normalized);
  if (!norm) return null;

  // UNC share: //server/share/repo[/...]
  if (norm.startsWith("//")) {
    const parts = norm.slice(2).split("/").filter(Boolean);
    if (parts.length >= 3) {
      return `//${parts[0]}/${parts[1]}/${parts[2]}`;
    }
    return null;
  }

  // Windows drive path: C:/path/to/repo or C:/Users/<user>/<group>/<repo>
  if (/^[a-zA-Z]:\//.test(norm)) {
    const parts = norm.split("/").filter(Boolean);
    if (parts.length >= 5 && parts[1].toLowerCase() === "users" && parts[2] && parts[3] && parts[4]) {
      return `${parts[0]}/${parts[1]}/${parts[2]}/${parts[3]}/${parts[4]}`;
    }
    if (parts.length >= 3) {
      return `${parts[0]}/${parts[1]}/${parts[2]}`;
    }
    return null;
  }

  // POSIX roots: /Users/<user>/<group>/<project>, /home/<user>/<group>/<project>, /workspace/<project>
  if (norm.startsWith("/")) {
    const parts = norm.split("/").filter(Boolean);
    if ((parts[0] === "Users" || parts[0] === "home") && parts.length >= 4) {
      return `/${parts[0]}/${parts[1]}/${parts[2]}/${parts[3]}`;
    }
    if (parts[0] === "workspace" && parts.length >= 2) {
      return `/${parts[0]}/${parts[1]}`;
    }
  }

  return null;
}

export function extractFilePathsFromCall(call: unknown): string[] {
  if (!isRecord(call)) return [];
  const args = isRecord(call.args) ? call.args : isRecord(call.arguments) ? call.arguments : {};
  const paths: string[] = [];

  const checkValue = (val: unknown) => {
    if (typeof val === "string") {
      const sanitized = normalizeFileUriOrPath(val);
      if (sanitized) paths.push(sanitized);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string") {
          const sanitized = normalizeFileUriOrPath(item);
          if (sanitized) paths.push(sanitized);
        }
      }
    }
  };

  for (const key of FILE_ARG_KEYS) {
    if (args[key] !== undefined) {
      checkValue(args[key]);
    }
  }

  if (isRecord(args.Arguments)) {
    const nested = args.Arguments;
    for (const key of FILE_ARG_KEYS) {
      if (nested[key] !== undefined) {
        checkValue(nested[key]);
      }
    }
  }

  return paths;
}

export function extractDirectoryPathsFromCall(call: unknown): string[] {
  if (!isRecord(call)) return [];
  const args = isRecord(call.args) ? call.args : isRecord(call.arguments) ? call.arguments : {};
  const dirs: string[] = [];

  const checkValue = (val: unknown) => {
    if (typeof val === "string") {
      const sanitized = normalizeFileUriOrPath(val);
      if (sanitized) dirs.push(sanitized);
    }
  };

  for (const key of DIR_ARG_KEYS) {
    if (args[key] !== undefined) {
      checkValue(args[key]);
    }
  }

  if (isRecord(args.Arguments)) {
    const nested = args.Arguments;
    for (const key of DIR_ARG_KEYS) {
      if (nested[key] !== undefined) {
        checkValue(nested[key]);
      }
    }
  }

  return dirs;
}

export function inferToolKind(toolName: string, serverName?: string): ParserToolKind {
  const lowerTool = (toolName || "").toLowerCase();
  const lowerServer = (serverName || "").toLowerCase();

  if (
    lowerServer === "github" ||
    lowerServer === "google-workspace" ||
    lowerServer === "patchitright" ||
    lowerServer === "chronicle" ||
    lowerServer === "jcodemunch" ||
    lowerServer === "jdocmunch" ||
    lowerServer === "sonarqube" ||
    lowerServer === "chrome-devtools-mcp"
  ) {
    return "mcp";
  }
  if (
    lowerTool === "run_command" ||
    lowerTool === "execute_command" ||
    lowerTool === "bash" ||
    lowerTool === "terminal"
  ) {
    return "command";
  }
  if (
    lowerTool === "invoke_subagent" ||
    lowerTool === "send_message" ||
    lowerTool === "spawn_subagent" ||
    lowerTool === "manage_subagents"
  ) {
    return "subagent";
  }
  if (lowerServer || lowerTool.startsWith("mcp_")) {
    return "mcp";
  }
  return "native";
}

export function parseToolCallMeta(call: unknown): {
  toolName: string;
  serverName?: string;
  kind: ParserToolKind;
  filePath?: string;
  toolArgs?: string;
} {
  const record = isRecord(call) ? call : {};
  let rawName = String(record.name || record.tool_name || record.ToolName || "");
  let serverName =
    typeof record.server_name === "string"
      ? record.server_name
      : typeof record.ServerName === "string"
        ? record.ServerName
        : undefined;
  const args = isRecord(record.args)
    ? record.args
    : isRecord(record.arguments)
      ? record.arguments
      : isRecord(record.Arguments)
        ? record.Arguments
        : {};

  // Handle call_mcp_tool wrapper pattern
  if (rawName === "call_mcp_tool" && typeof args.ToolName === "string" && args.ToolName) {
    rawName = args.ToolName;
    if (typeof args.ServerName === "string" && args.ServerName) {
      serverName = args.ServerName;
    }
  } else if (rawName.startsWith("mcp_")) {
    const parts = rawName.split("_");
    if (parts.length >= 3) {
      serverName = parts[1];
      rawName = parts.slice(2).join("_");
    }
  } else {
    for (const s of KNOWN_SERVERS) {
      if (rawName.startsWith(`${s}_`)) {
        serverName = s.replaceAll("_", "-");
        rawName = rawName.slice(s.length + 1);
        break;
      }
    }
  }

  const kind = inferToolKind(rawName, serverName);
  const filePaths = extractFilePathsFromCall(call);
  const filePath = filePaths.length > 0 ? filePaths[0] : undefined;
  const toolArgs = normalizePayload(args);

  return { toolName: rawName, serverName, kind, filePath, toolArgs };
}
