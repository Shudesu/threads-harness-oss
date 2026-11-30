import { describe, expect, it } from "vitest";
import { inspectThreadsToken } from "../web/connect-hints";

const good = "THAA" + "a1B2".repeat(40);

describe("inspectThreadsToken", () => {
  it("空は empty、正しい形は ok", () => {
    expect(inspectThreadsToken("").level).toBe("empty");
    expect(inspectThreadsToken(good).level).toBe("ok");
  });
  it("前後の空白・引用符・Bearer を取り除く", () => {
    expect(inspectThreadsToken(` "${good}" \n`).normalized).toBe(good);
    expect(inspectThreadsToken(`Bearer ${good}`).normalized).toBe(good);
  });
  it("途中の空白・URL・ユーザーIDは error", () => {
    expect(inspectThreadsToken(good.slice(0, 50) + " " + good.slice(50)).level).toBe("error");
    expect(inspectThreadsToken("https://developers.facebook.com/").message).toContain("URL");
    expect(inspectThreadsToken("1234567890123").message).toContain("ユーザー ID");
  });
  it("アプリシークレット・Instagram・Facebook のトークンの貼り間違いを直し方つきで止める", () => {
    expect(inspectThreadsToken("0123456789abcdef0123456789abcdef").message).toContain("アプリシークレット");
    expect(inspectThreadsToken("IGAA" + "x".repeat(120)).message).toContain("Instagram");
    expect(inspectThreadsToken("EAA" + "x".repeat(120)).message).toContain("Facebook");
  });
  it("TH 以外・短いものは warn（保存は止めない）", () => {
    expect(inspectThreadsToken("hello-token").level).toBe("warn");
    const short = inspectThreadsToken("THAA" + "x".repeat(30));
    expect(short.level).toBe("warn");
    expect(short.message).toContain("短期トークン");
  });
});
