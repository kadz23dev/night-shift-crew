import request from "supertest";
import { createApp } from "../src/api/app";
import type { NewTask, TaskItem, TaskStore } from "../src/api/task-store";

const sampleTask: TaskItem = {
  id: "task-1",
  title: "Check overnight report",
  description: "Review the latest run",
  done: false,
  owner: "Night Shift Crew",
  createdAt: "2026-12-18T00:00:00.000Z"
};

function createStore(): jest.Mocked<TaskStore> {
  const list = jest.fn<Promise<TaskItem[]>, []>().mockResolvedValue([sampleTask]);
  const findById = jest
    .fn<Promise<TaskItem | null>, [string]>()
    .mockResolvedValue(sampleTask);
  const create = jest
    .fn<Promise<TaskItem>, [NewTask]>()
    .mockImplementation(async (input) => ({ ...sampleTask, ...input }));
  const complete = jest
    .fn<Promise<void>, [string]>()
    .mockResolvedValue(undefined);

  return {
    list,
    findById,
    create,
    complete
  };
}

describe("task API", () => {
  it("lists tasks", async () => {
    const store = createStore();
    const response = await request(createApp(store)).get("/api/tasks");

    expect(response.status).toBe(200);
    expect(response.body).toEqual([sampleTask]);
    expect(store.list).toHaveBeenCalledTimes(1);
  });

  it("lists only open tasks", async () => {
    const store = createStore();
    store.list.mockResolvedValue([
      sampleTask,
      { ...sampleTask, id: "task-2", title: "Finished task", done: true }
    ]);

    const response = await request(createApp(store)).get("/api/tasks/open");

    expect(response.status).toBe(200);
    expect(response.body).toEqual([sampleTask]);
  });

  it("returns a task by id", async () => {
    const store = createStore();
    const response = await request(createApp(store)).get("/api/tasks/task-1");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      id: sampleTask.id,
      title: sampleTask.title,
      done: sampleTask.done
    });
    expect(store.findById).toHaveBeenCalledWith("task-1");
  });

  it("rejects a task without a title", async () => {
    const store = createStore();
    const response = await request(createApp(store))
      .post("/api/tasks")
      .send({ title: "   " });

    expect(response.status).toBe(400);
    expect(store.create).not.toHaveBeenCalled();
  });

  it("creates a task and trims the title", async () => {
    const store = createStore();
    const response = await request(createApp(store))
      .post("/api/tasks")
      .send({ title: "  Fix a typo  ", description: "  In the report  " });

    expect(response.status).toBe(201);
    expect(store.create).toHaveBeenCalledWith({
      title: "Fix a typo",
      description: "In the report"
    });
  });

  it("returns an error when task creation fails", async () => {
    const store = createStore();
    store.create.mockRejectedValue(new Error("database unavailable"));

    const response = await request(createApp(store))
      .post("/api/tasks")
      .send({ title: "Try again later" });

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Could not create task." });
  });

  it("marks a task complete", async () => {
    const store = createStore();
    const response = await request(createApp(store)).patch(
      "/api/tasks/task-1/done"
    );

    expect(response.status).toBe(204);
    expect(store.complete).toHaveBeenCalledWith("task-1");
  });
});
