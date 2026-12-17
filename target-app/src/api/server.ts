import mongoose from "mongoose";
import { createApp } from "./app";

const port = Number(process.env.PORT ?? 3001);
const mongoUri =
  process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017/night-shift-crew";

mongoose
  .connect(mongoUri)
  .then(() => createApp().listen(port, () => console.log(`API listening on ${port}`)))
  .catch((error: unknown) => {
    console.error("Could not connect to MongoDB:", error);
    process.exitCode = 1;
  });
