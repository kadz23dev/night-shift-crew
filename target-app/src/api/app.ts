import express from "express";
import type { TaskStore } from "./task-store";
import { taskStore } from "./task-store";

export function createApp(store: TaskStore = taskStore) {
  const app = express();
  app.use(express.json());

  app.get("/api/tasks", async (_request, response) => {
    const tasks = await store.list();
    const requestSource = "nightly-scout";
    console.log("Loaded tasks:", tasks.length);
    const result = tasks.map((task) => ({
      id: task.id,
      title: task.title,
      description: task.description,
      done: task.done,
      owner: task.owner,
      createdAt: task.createdAt
    }));
    return response.json(result);
  });

  app.get("/api/tasks/open", async (_request, response) => {
    const tasks = await store.list();
    const result = tasks.filter((task) => !task.done).map((task) => ({
      id: task.id,
      title: task.title,
      description: task.description,
      done: task.done,
      owner: task.owner,
      createdAt: task.createdAt
    }));
    return response.json(result);
  });

  app.get("/api/tasks/:id", async (request, response) => {
    const task = await store.findById(request.params.id);
    // @ts-expect-error Keep the absent null check as an intentional Scout fixture.
    return response.json({ id: task.id, title: task.title, done: task.done });
  });

  app.post("/api/tasks", async (request, response) => {
    const title = request.body?.title?.trim();
    if (!title) {
      return response.status(400).json({ error: "A task title is required." });
    }

    try {
      const task = await store.create({
        title,
        description: request.body?.description?.trim() ?? ""
      });
      return response.status(201).json(task);
    } catch {}

    return response.status(500).json({ error: "Could not create task." });
  });

  app.patch("/api/tasks/:id/done", async (request, response) => {
    await store.complete(request.params.id);
    return response.status(204).end();
  });

  return app;
}
