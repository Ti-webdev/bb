import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { expect, it, onTestFinished } from "vitest";
import { copyOmpJournalForMove, forkOmpJournal } from "./omp-checkpoint.js";

async function journal() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bb-omp-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const env = { PI_CODING_AGENT_DIR: root };
  const dir = path.join(root, "sessions", "example");
  await fs.mkdir(dir, { recursive: true });
  const sessionId = randomUUID();
  const source = path.join(dir, `example_${sessionId}.jsonl`);
  const original = [
    { type: "title", title: "Example" },
    {
      type: "session",
      version: 3,
      id: sessionId,
      cwd: root,
      additionalDirectories: [dir],
    },
    {
      type: "message",
      id: "one",
      parentId: null,
      message: {
        role: "user",
        content: "<system_instructions>Rules</system_instructions>\n\nQuestion",
      },
    },
    {
      type: "message",
      id: "sibling",
      parentId: "one",
      message: { role: "assistant", content: "Old answer" },
    },
    {
      type: "message",
      id: "two",
      parentId: "one",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Working" },
          { type: "toolCall", id: "call" },
        ],
        stopReason: "toolUse",
      },
    },
    {
      type: "message",
      id: "result",
      parentId: "two",
      message: {
        role: "toolResult",
        toolCallId: "call",
        content: [{ type: "text", text: "42" }],
      },
    },
    {
      type: "message",
      id: "three",
      parentId: "result",
      message: { role: "assistant", content: "An" },
    },
    {
      type: "message",
      id: "four",
      parentId: "three",
      message: { role: "assistant", content: "swer" },
    },
    {
      type: "message",
      id: "five",
      parentId: "four",
      message: { role: "user", content: "again" },
    },
    {
      type: "message",
      id: "six",
      parentId: "five",
      message: { role: "assistant", content: "Later" },
    },
    {
      type: "message",
      id: "seven",
      parentId: "six",
      message: { role: "user", content: "again" },
    },
    {
      type: "message",
      id: "eight",
      parentId: "seven",
      message: {
        role: "user",
        content:
          "Keep\n\n[image attachment on disk: /tmp/image.png]\n\n\n\n\n\nOmit",
      },
    },
    {
      type: "message",
      id: "nine",
      parentId: "eight",
      message: {
        role: "user",
        content: [
          { type: "text", text: "Keep\n\n\n\n\n\nOmit" },
          { type: "image", data: "one" },
          { type: "image", data: "two" },
        ],
      },
    },
    { type: "custom", id: "late", parentId: "one", activeLeafId: "nine" },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");
  await fs.writeFile(source, original);
  async function cut(
    role: string,
    text: string,
    action = "through",
    extra = {},
  ) {
    const checkpoint = JSON.stringify({
      action,
      role,
      length: text.length,
      digest: createHash("sha256").update(text).digest("hex"),
      createdAt: 0,
      ...extra,
      ...(action === "replace" ? { text: "Edited" } : {}),
    });
    const fork = await forkOmpJournal({
      env,
      sessionId,
      cwd: root,
      checkpoint,
    });
    const file = (await fs.readdir(dir)).find((name) =>
      name.endsWith(`_${fork.id}.jsonl`),
    )!;
    const lines = (await fs.readFile(path.join(dir, file), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(await fs.readFile(source, "utf8")).toBe(original);
    return lines.slice(1).map((entry) => entry.message);
  }
  return { cut, dir, env, source, sessionId, original };
}

it("moves the entire OMP conversation including the active leaf, history and local artifacts without changing the source", async () => {
  const { dir, env, source, sessionId, original } = await journal();
  const cwd = path.join(dir, "checkout");
  await fs.mkdir(cwd);
  const artifacts = source.slice(0, -".jsonl".length);
  await fs.mkdir(artifacts);
  await fs.writeFile(path.join(artifacts, "note"), "saved context");
  const handle = randomUUID();
  await fs.writeFile(
    path.join(env.PI_CODING_AGENT_DIR, "acp-session-handles.json"),
    JSON.stringify({ [handle]: sessionId }),
  );
  const copy = await copyOmpJournalForMove({ env, cwd, sessionId: handle });
  const file = (await fs.readdir(dir)).find((name) =>
    name.endsWith(`_${copy?.id}.jsonl`),
  )!;
  const lines = (await fs.readFile(path.join(dir, file), "utf8"))
    .trimEnd()
    .split("\n");
  expect(lines[0]).toBe(original.split("\n")[0]);
  const header = JSON.parse(lines[1]!);
  expect(header).toMatchObject({ cwd, id: copy?.id, version: 3 });
  expect(header.additionalDirectories).toBeUndefined();
  expect(lines.slice(2)).toEqual(original.split("\n").slice(2));
  expect(
    await fs.readFile(
      path.join(dir, file.slice(0, -".jsonl".length), "note"),
      "utf8",
    ),
  ).toBe("saved context");
  expect(await fs.readFile(source, "utf8")).toBe(original);
});

it("does not mistake another name for the same directory for a move", async () => {
  const { dir, env, sessionId } = await journal();
  const cwd = path.join(dir, "alias");
  await fs.symlink(env.PI_CODING_AGENT_DIR, cwd, "junction");
  expect(await copyOmpJournalForMove({ env, cwd, sessionId })).toBeUndefined();
});

it("cuts at an assistant bubble before tool execution, but retains complete earlier tool groups", async () => {
  const { cut } = await journal();
  expect(await cut("assistant", "Working")).toEqual([
    expect.objectContaining({ role: "user" }),
    {
      role: "assistant",
      content: [{ type: "text", text: "Working" }],
      stopReason: "stop",
    },
  ]);
  const edited = await cut("assistant", "Answer", "replace");
  expect(edited.map((m) => m.role)).toEqual([
    "user",
    "assistant",
    "toolResult",
    "assistant",
  ]);
  expect(edited.at(-1).content).toEqual([{ type: "text", text: "Edited" }]);
  expect(await cut("user", "Question")).toEqual([
    expect.objectContaining({ role: "user" }),
  ]);
});

it("keeps only the selected group's images or their on-disk placeholders", async () => {
  const { cut } = await journal();
  const text = "Keep\n\n\n\n\n\nOmit";
  const diskPrefix = "Keep\n\n[image attachment on disk: /tmp/image.png]";
  const diskText = diskPrefix + text.slice(4);
  const onDisk = {
    digest: createHash("sha256").update(diskText).digest("hex"),
    length: diskText.length,
    inputPrefix: { length: diskPrefix.length, images: 0 },
  };
  const disk = await cut("user", text, "through", {
    images: 1,
    inputPrefix: { length: 4, images: 1 },
    onDisk,
  });
  expect(disk.at(-1).content).toEqual([{ type: "text", text: diskPrefix }]);
  const inline = await cut("user", text, "through", {
    images: 2,
    inputPrefix: { length: 4, images: 1 },
    onDisk: { ...onDisk, digest: "0".repeat(64) },
  });
  expect(inline.at(-1).content).toEqual([
    { type: "text", text: "Keep" },
    { type: "image", data: "one" },
  ]);
});

it("does not publish a journal for a stale, off-branch, or ambiguous target", async () => {
  const { cut, dir } = await journal();
  const before = await fs.readdir(dir);
  await expect(cut("assistant", "Old answer")).rejects.toThrow(/uniquely/);
  await expect(cut("user", "again", "before")).rejects.toThrow(/uniquely/);
  expect(await fs.readdir(dir)).toEqual(before);
});
