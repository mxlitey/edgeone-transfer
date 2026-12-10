import { randomCode } from "./security.js";

const MAX_ATTEMPTS = 6;

// 短码冲突重试：网页上传与 MCP 上传共用，保证两条路径的分配规则一致
export async function allocateCode(db) {
  for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
    const code = randomCode(7);
    const { data } = await db.from("transfers").select("id").eq("code", code).maybeSingle();
    if (!data) return code;
  }
  throw new Error("短码分配失败，请重试");
}
