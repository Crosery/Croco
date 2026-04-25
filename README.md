# cc-server

Claude Code remote control server. See `../docs/superpowers/specs/2026-04-26-claude-code-server-design.md` for design.

## 开发说明

在 T2 添加第一个 `.ts` 文件之前，`npm run typecheck` 会因为 TS18003（"No inputs were found"）退出 2。这是 TypeScript 在空项目上的标准行为，T2 后会自动消失。
