import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

const staticOpts = { dotfiles: "ignore", fallthrough: true };

app.use("/art", express.static(path.join(__dirname, "art"), staticOpts));
app.use("/css", express.static(path.join(__dirname, "css"), staticOpts));
app.use("/js", express.static(path.join(__dirname, "js"), staticOpts));

app.get(["/", "/index.html"], (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, HOST, () => {
  console.log(`Little Wins server listening on http://${HOST}:${PORT}`);
});
