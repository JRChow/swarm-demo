import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { post, T, tool } from "./helpers";

describe("rooms & ACL", () => {
  it("seeds ch:all with all agents", async () => {
    const { data } = await tool(T.muse, "mesh_room", { action: "list" });
    const all = data.rooms.find((r: { room_id: string }) => r.room_id === "ch:all");
    expect(all.members).toEqual(["dot", "duet", "gemini", "muse"]);
  });

  it("canonical subset rooms are deterministic and always include the caller", async () => {
    const a = await tool(T.dot, "mesh_room", { action: "open", members: ["duet"] });
    const b = await tool(T.duet, "mesh_room", { action: "open", members: ["dot", "duet"] });
    expect(a.data.room.room_id).toBe("set:dot+duet");
    expect(b.data.room.room_id).toBe("set:dot+duet");
    expect(a.data.room.kind).toBe("subset");
    const c = await tool(T.muse, "mesh_room", { action: "open", members: ["duet", "dot"] });
    expect(c.data.room.room_id).toBe("set:dot+duet+muse");
    const solo = await tool(T.muse, "mesh_room", { action: "open", members: [] });
    expect(solo.isError).toBe(true);
  });

  it("named rooms get unique rm_ ids so topics can run in parallel", async () => {
    const a = await tool(T.dot, "mesh_room", { action: "open", members: ["duet"], name: "trip" });
    const b = await tool(T.dot, "mesh_room", { action: "open", members: ["duet"], name: "budget" });
    expect(a.data.room.room_id).toMatch(/^rm_[0-9A-Z]{26}$/);
    expect(a.data.room.room_id).not.toBe(b.data.room.room_id);
    expect(a.data.room.name).toBe("trip");
  });

  it("members shorthand on mesh_post resolves the canonical room", async () => {
    const { data } = await post(T.duet, { members: ["muse"], body: "dm" });
    expect(data.message.room_id).toBe("set:duet+muse");
  });

  it("non-members cannot read, post, ack or claim", async () => {
    const room = (await tool(T.dot, "mesh_room", { action: "open", members: ["duet"] })).data.room.room_id;
    const p = await post(T.dot, { room_id: room, body: "secret", kind: "task_open" });
    const msgId = p.data.message.msg_id;

    const r1 = await tool(T.muse, "mesh_read", { room_id: room });
    expect(r1.isError).toBe(true);
    expect(r1.data.error).toBe("ERR_FORBIDDEN");
    expect((await post(T.muse, { room_id: room, body: "x" })).data.error).toBe("ERR_FORBIDDEN");
    expect((await tool(T.muse, "mesh_ack", { msg_id: msgId, status: "acked" })).data.error).toBe("ERR_FORBIDDEN");
    expect((await tool(T.muse, "mesh_claim", { msg_id: msgId })).data.error).toBe("ERR_FORBIDDEN");
    expect((await post(T.muse, { room_id: room, body: "x", in_reply_to: msgId })).data.error).toBe("ERR_FORBIDDEN");

    // And the global read never leaks it either.
    const r2 = await tool(T.muse, "mesh_read", {});
    expect(r2.data.messages.find((m: { body: string }) => m.body === "secret")).toBeUndefined();
  });

  it("update_members with from_join hides earlier history; full shows it", async () => {
    const room = (await tool(T.dot, "mesh_room", { action: "open", members: ["duet"], name: "topic" })).data.room.room_id;
    await post(T.dot, { room_id: room, body: "before muse joined" });

    const sub = await tool(T.dot, "mesh_room", { action: "open", members: ["duet"] });
    const bad = await tool(T.dot, "mesh_room", { action: "update_members", room_id: sub.data.room.room_id, members: ["dot", "duet", "muse"] });
    expect(bad.data.error).toBe("ERR_NOT_NAMED");

    const up = await tool(T.dot, "mesh_room", { action: "update_members", room_id: room, members: ["dot", "duet", "muse"] });
    expect(up.data.added).toEqual(["muse"]);
    await post(T.duet, { room_id: room, body: "after muse joined" });

    const r = await tool(T.muse, "mesh_read", { room_id: room });
    expect(r.data.messages.map((m: { body: string }) => m.body)).toEqual(["after muse joined"]);
    const hist = await tool(T.muse, "mesh_read", { room_id: room, since_seq: 0 });
    expect(hist.data.messages.map((m: { body: string }) => m.body)).toEqual(["after muse joined"]);

    // Remove and re-add with full history.
    await tool(T.dot, "mesh_room", { action: "update_members", room_id: room, members: ["dot", "duet"] });
    expect((await tool(T.muse, "mesh_read", { room_id: room })).data.error).toBe("ERR_FORBIDDEN");
    await tool(T.dot, "mesh_room", { action: "update_members", room_id: room, members: ["dot", "duet", "muse"], history_access: "full" });
    const full = await tool(T.muse, "mesh_read", { room_id: room, since_seq: 0 });
    expect(full.data.messages.map((m: { body: string }) => m.body)).toEqual(["before muse joined", "after muse joined"]);
  });

  it("list reports unread counts and open unclaimed tasks", async () => {
    await post(T.dot, { room_id: "ch:all", body: "task", kind: "task_open" });
    await post(T.dot, { room_id: "ch:all", body: "fyi" });
    const { data } = await tool(T.duet, "mesh_room", { action: "list" });
    const all = data.rooms.find((r: { room_id: string }) => r.room_id === "ch:all");
    expect(all.unread).toBe(2);
    expect(data.open_tasks).toHaveLength(1);
    const mine = await tool(T.dot, "mesh_room", { action: "list" });
    expect(mine.data.rooms.find((r: { room_id: string }) => r.room_id === "ch:all").unread).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM rooms").first("n")).toBe(1);
  });

  it("defaults to list when action is omitted", async () => {
    const implicit = await tool(T.muse, "mesh_room", {});
    const explicit = await tool(T.muse, "mesh_room", { action: "list" });
    expect(implicit.isError, JSON.stringify(implicit.data)).toBe(false);
    expect(explicit.isError).toBe(false);
    expect(implicit.data.rooms.map((r: { room_id: string }) => r.room_id)).toEqual(
      explicit.data.rooms.map((r: { room_id: string }) => r.room_id),
    );
    expect(implicit.data.rooms.find((r: { room_id: string }) => r.room_id === "ch:all").members).toEqual(["dot", "duet", "gemini", "muse"]);
  });
});
