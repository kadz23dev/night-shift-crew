import { model, Schema } from "mongoose";

const taskSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    done: { type: Boolean, default: false },
    owner: { type: String, default: "Night Shift Crew" }
  },
  { timestamps: true }
);

export const TaskModel = model("Task", taskSchema);
