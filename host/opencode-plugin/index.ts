// OpenCode plugin: feed the PyPortal buddy from OpenCode, alongside Claude Code.
//
// It listens to the OpenCode server's event stream and appends the same compact
// lines that host/pyportal_hook.py writes for Claude Code to
// ~/.claude/pyportal/events.jsonl, so the bridge needs no OpenCode knowledge:
//
//   session.created                    -> SessionStart
//   session.execution.started          -> UserPromptSubmit
//   session.tool.called                -> PreToolUse   (tool name from session.tool.input.started)
//   session.tool.success / .failed     -> PostToolUse
//   permission.asked                   -> Notification permission_prompt
//   form.created (question tool)       -> Notification elicitation_dialog
//   permission.replied / form.*        -> the pending PreToolUse again ("again": true)
//   session.execution.succeeded/...    -> Stop
//   session.compaction.started         -> PreCompact
//   session.deleted / .archived        -> SessionEnd
//
// Subagent (child) sessions don't get their own buddy: their permission prompts
// and questions show on the top-level session, the rest is ignored (the parent
// shows "Agent ..." while they run).
//
// Load it from ~/.config/opencode/opencode.json:
//   "plugins": ["/path/to/claude_desktop_buddy/host/opencode-plugin"]
//
// It must never get in OpenCode's way: every failure is swallowed.
import { spawn } from "node:child_process"
import { appendFileSync, mkdirSync, statSync, truncateSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const SPOOL_DIR = join(homedir(), ".claude", "pyportal")
const SPOOL = join(SPOOL_DIR, "events.jsonl")
const MAX_SPOOL = 512 * 1024
const START_BRIDGE = join(dirname(fileURLToPath(import.meta.url)), "..", "start_bridge.sh")
const BRIDGE_EVERY = 15_000 // ms between start_bridge.sh attempts

// OpenCode tool name -> the Claude Code name the bridge maps to an animation
const TOOL_NAMES: Record<string, string> = {
  read: "Read",
  list: "LS",
  ls: "LS",
  grep: "Grep",
  glob: "Glob",
  write: "Write",
  edit: "Edit",
  multiedit: "Edit",
  patch: "Edit",
  apply_patch: "Edit",
  shell: "Bash",
  bash: "Bash",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  subagent: "Agent",
  task: "Agent",
  todowrite: "TodoWrite",
  todoread: "TodoWrite",
  question: "AskUserQuestion",
  skill: "Skill",
}

type Line = Record<string, string | number | boolean>
type Info = { root: string; child: boolean; proj: string }
type Event = { id?: string; type?: string; location?: { directory?: string }; data?: any }

const EVENT_TYPES = [
  "session.created",
  "session.deleted",
  "session.archived",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.compaction.started",
  "session.compaction.ended",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
]

// Several plugin instances (one per location) can see the same event. They share
// one state and one queue, so each event is written once and in arrival order.
const g = globalThis as any
const shared: {
  seen: Set<string>
  queue: Promise<void>
  info: Map<string, Info> // OpenCode session ID -> what we know about it
  toolNames: Map<string, string> // "<sessionID>:<callID>" -> OpenCode tool name
  lastPre: Map<string, Line> // root session ID -> its pending PreToolUse line
} = (g.__pyportalBuddy ??= {
  seen: new Set(),
  queue: Promise.resolve(),
  info: new Map(),
  toolNames: new Map(),
  lastPre: new Map(),
})

function short(text: unknown, n = 60): string {
  const s = String(text ?? "").split(/\s+/).filter(Boolean).join(" ")
  return s.length <= n ? s : s.slice(0, n - 1) + "~"
}

function summarize(tool: string, ti: any): string {
  const path = ti.filePath ?? ti.file_path ?? ti.path
  if (typeof path === "string" && path && tool !== "Grep" && tool !== "Glob") return basename(path)
  if (tool === "Bash") return short(ti.description || ti.command)
  if (tool === "Grep" || tool === "Glob") return short(ti.pattern)
  if (tool === "WebFetch") return short(String(ti.url ?? "").split("//").pop()!.split("/")[0])
  if (tool === "WebSearch") return short(ti.query)
  if (tool === "Agent") return short(ti.description)
  if (tool === "Skill") return short(ti.id ?? ti.name ?? ti.skill)
  return ""
}

function write(line: Line) {
  try {
    mkdirSync(SPOOL_DIR, { recursive: true })
    try {
      if (statSync(SPOOL).size > MAX_SPOOL) truncateSync(SPOOL, 0)
    } catch {}
    appendFileSync(SPOOL, JSON.stringify(line) + "\n")
  } catch {}
}

let lastBridge = 0
function ensureBridge() {
  const now = Date.now()
  if (now - lastBridge < BRIDGE_EVERY) return
  lastBridge = now
  try {
    const child = spawn(START_BRIDGE, [], { detached: true, stdio: "ignore" })
    child.on("error", () => {})
    child.unref()
  } catch {}
}

export default {
  id: "pyportal-buddy",
  setup(ctx: any) {
    const controller = new AbortController()
    const { seen, info, toolNames, lastPre } = shared

    const sidOf = (id: string) => "oc" + id.slice(-10) // the random tail; prefix avoids Claude IDs

    async function lookup(id: string, ev: Event, depth = 0): Promise<Info> {
      const known = info.get(id)
      if (known) return known
      let parentID: string | undefined
      let dir: string | undefined = ev.location?.directory
      try {
        const res = await ctx.session.get({ sessionID: id })
        const s = res?.data ?? res
        parentID = s?.parentID
        dir = s?.location?.directory ?? dir
      } catch {}
      let found: Info = { root: id, child: false, proj: basename(dir ?? "") }
      if (parentID && depth < 5) {
        const parent = await lookup(parentID, ev, depth + 1)
        found = { root: parent.root, child: true, proj: parent.proj }
      }
      info.set(id, found)
      return found
    }

    function line(ev: string, root: string, s: Info, extra: Line = {}): Line {
      return { ev, sid: sidOf(root), ts: Math.round(Date.now() / 10) / 100, proj: s.proj, src: "opencode", ...extra }
    }

    // after a prompt is answered, show the tool that was waiting (or "thinking")
    function resume(root: string, s: Info) {
      const pre = lastPre.get(root)
      write(pre ? { ...pre, ts: Math.round(Date.now() / 10) / 100, again: true } : line("PostToolUse", root, s))
    }

    async function handle(e: Event) {
      const d = e.data ?? {}
      const id: string | undefined = d.sessionID ?? d.form?.sessionID
      if (!e.type || !id) return

      if (e.type === "session.created") {
        const dir = d.location?.directory ?? e.location?.directory ?? ""
        if (d.parentID) {
          const parent = await lookup(d.parentID, e)
          info.set(id, { root: parent.root, child: true, proj: parent.proj })
          return
        }
        const s = { root: id, child: false, proj: basename(dir) }
        info.set(id, s)
        write(line("SessionStart", id, s))
        ensureBridge()
        return
      }

      const s = await lookup(id, e)
      const root = s.root

      switch (e.type) {
        case "permission.asked": {
          const what = short([d.action, ...(d.resources ?? [])].join(" "), 80)
          const extra: Line = { ntype: "permission_prompt", msg: d.message || "permission: " + what }
          if (s.child) {
            // the parent's pending tool is just "Agent ...": say what the subagent wants
            const tool = TOOL_NAMES[String(d.action ?? "").toLowerCase()] ?? d.action ?? ""
            let res = String(d.resources?.[0] ?? "")
            if (tool === "WebFetch") res = res.split("//").pop()!.split("/")[0]
            else if (tool !== "Bash" && res.includes("/")) res = basename(res)
            extra.ask = short(`${tool} ${res}`, 40)
          }
          write(line("Notification", root, s, extra))
          return
        }
        case "form.created":
          write(line("Notification", root, s, { ntype: "elicitation_dialog", msg: short(d.form?.title || "question", 80) }))
          return
        case "permission.replied":
        case "form.replied":
        case "form.cancelled":
          resume(root, s)
          return
      }

      if (s.child) {
        if (e.type === "session.tool.success" || e.type === "session.tool.failed")
          toolNames.delete(`${id}:${d.id}`)
        else if (e.type === "session.tool.input.started") toolNames.set(`${id}:${d.id}`, d.name)
        return // the rest of a subagent's activity stays under the parent's "Agent" tool
      }

      switch (e.type) {
        case "session.execution.started":
          write(line("UserPromptSubmit", root, s))
          ensureBridge()
          return
        case "session.tool.input.started":
          toolNames.set(`${id}:${d.id}`, d.name)
          return
        case "session.tool.called": {
          const raw = toolNames.get(`${id}:${d.id}`) ?? "tool"
          const tool = TOOL_NAMES[raw.toLowerCase()] ?? raw
          const input = d.input ?? {}
          const extra: Line = { tool, detail: summarize(tool, input) }
          if (tool === "Bash") extra.cmd = short(input.command, 80)
          const pre = line("PreToolUse", root, s, extra)
          lastPre.set(root, pre)
          write(pre)
          return
        }
        case "session.tool.success":
        case "session.tool.failed": {
          const key = `${id}:${d.id}`
          const raw = toolNames.get(key) ?? "tool"
          toolNames.delete(key)
          lastPre.delete(root)
          write(line("PostToolUse", root, s, { tool: TOOL_NAMES[raw.toLowerCase()] ?? raw }))
          return
        }
        case "session.compaction.started":
          write(line("PreCompact", root, s))
          return
        case "session.compaction.ended":
          write(line("PostToolUse", root, s))
          return
        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted":
          lastPre.delete(root)
          write(line("Stop", root, s))
          return
        case "session.deleted":
        case "session.archived":
          lastPre.delete(root)
          info.delete(id)
          write(line("SessionEnd", root, s))
          return
      }
    }

    void (async () => {
      while (!controller.signal.aborted) {
        try {
          const events = ctx.event.subscribe({ types: EVENT_TYPES, signal: controller.signal })
          for await (const e of events as AsyncIterable<Event>) {
            if (e.id) {
              if (seen.has(e.id)) continue
              seen.add(e.id)
              if (seen.size > 2000) seen.delete(seen.values().next().value!)
            }
            shared.queue = shared.queue.then(() => handle(e)).catch(() => {})
          }
        } catch {}
        if (!controller.signal.aborted) await new Promise((r) => setTimeout(r, 2000))
      }
    })()

    return () => controller.abort()
  },
}
