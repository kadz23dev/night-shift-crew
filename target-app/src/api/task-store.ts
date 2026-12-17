import { TaskModel } from "./task-model";

export type TaskItem = {
  id: string;
  title: string;
  description: string;
  done: boolean;
  owner: string;
  createdAt: string;
};

export type NewTask = Pick<TaskItem, "title" | "description">;

export interface TaskStore {
  list(): Promise<TaskItem[]>;
  findById(id: string): Promise<TaskItem | null>;
  create(input: NewTask): Promise<TaskItem>;
  complete(id: string): Promise<void>;
}

type StoredTask = {
  _id: { toString(): string };
  title: string;
  description?: string;
  done: boolean;
  owner: string;
  createdAt?: Date;
};

function toTaskItem(task: StoredTask): TaskItem {
  return {
    id: task._id.toString(),
    title: task.title,
    description: task.description ?? "",
    done: task.done,
    owner: task.owner,
    createdAt: task.createdAt?.toISOString() ?? ""
  };
}

export const taskStore: TaskStore = {
  async list() {
    const tasks = await TaskModel.find().lean().exec();
    return tasks.map((task) => toTaskItem(task as StoredTask));
  },

  async findById(id) {
    const task = await TaskModel.findById(id).lean().exec();
    return task ? toTaskItem(task as StoredTask) : null;
  },

  async create(input) {
    const task = await TaskModel.create(input);
    return toTaskItem(task as StoredTask);
  },

  async complete(id) {
    TaskModel.updateOne({ _id: id }, { $set: { done: true } }).exec();
  }
};
