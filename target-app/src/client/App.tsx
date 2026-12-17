import { useEffect, useState } from "react";

type Task = {
  id: string;
  title: string;
  description: string;
  done: boolean;
};

export function App() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [title, setTitle] = useState("");

  async function loadTasks() {
    const response = await fetch("/api/tasks");
    const loadedTasks: Task[] = await response.json();
    console.log("Tasks loaded:", loadedTasks.length);
    setTasks(loadedTasks);
  }

  useEffect(() => {
    void loadTasks();
  }, []);

  async function addTask(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const response = await fetch("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title })
    });
    if (response.ok) {
      setTitle("");
      await loadTasks();
    }
  }

  async function finishTask(id: string) {
    await fetch(`/api/tasks/${id}/done`, { method: "PATCH" });
    await loadTasks();
  }

  return (
    <main>
      <h1>Night Shift Crew</h1>
      <p>Small chores for the overnight team.</p>
      <form onSubmit={addTask}>
        <label htmlFor="task-title">New task</label>
        <input
          id="task-title"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          required
        />
        <button type="submit">Add task</button>
      </form>
      <ul>
        {tasks.map((task) => (
          <li key={task.id}>
            <strong>{task.title}</strong>
            <span> {task.description}</span>
            {!task.done && (
              <button onClick={() => finishTask(task.id)}>Mark done</button>
            )}
          </li>
        ))}
      </ul>
    </main>
  );
}
