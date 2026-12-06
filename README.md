# suizhi-image-api

穗织工坊「识图」功能的中转：上传一张图（官方 CG / 同人图 / 二创 / P 图），告诉你它出自哪部 galgame。

浏览器不能直接调 SauceNAO / IQDB / 视觉模型（都没有 CORS 头），所以用这个 Vercel 函数代发请求。

## 部署（Vercel，免费）

1. 用 GitHub 账号登录 <https://vercel.com>（**不需要邮箱验证**）
2. 右上 **Add New… → Project**
3. 找到 `suizhi-image-api` 这个仓库 → **Import**
4. Framework Preset 保持 **Other**，Build 命令留空，直接 **Deploy**（十几秒）
5. 部署完得到地址，形如 `https://suizhi-image-api-xxxx.vercel.app`
   接口是：`https://suizhi-image-api-xxxx.vercel.app/api/identify`
6. **可选但建议**：Project → **Settings → Environment Variables** 里加（加完要 **Redeploy**）：

| 变量 | 作用 | 不加的后果 |
|---|---|---|
| `SAUCENAO_KEY` | SauceNAO 的 API key（<https://saucenao.com/user.php?page=register> 免费注册） | 只能走 IQDB，命中率低得多 |
| `VISION_BASE` | 视觉模型的 OpenAI 兼容地址，如 `https://dashscope.aliyuncs.com/compatible-mode/v1` | 反查失败就没有兜底（P 图认不出） |
| `VISION_KEY` | 上面那个服务的 key | 同上 |
| `VISION_MODEL` | `qwen-vl-plus` / `glm-4v-flash` / `gpt-4o-mini` | 默认 `qwen-vl-plus` |
| `ALLOW_ORIGIN` | 允许调用的页面来源，逗号分隔：`https://chaowuanqing.github.io,https://localhost` | 任何人都能用你的额度 |

7. 回到穗织工坊网页 → 「识图」→ 展开「识图服务地址」→ 粘贴 `https://xxx.vercel.app/api/identify` → 保存

## 接口

```
POST /api/identify?mode=auto|search|vision
Content-Type: image/jpeg
Body: 图片二进制（建议 ≤1MB，页面会自动压到 1600px）

200 → {
  matches: [{ similarity, title, source, url, thumb, index }],
  vision: { text } | null,
  errors: [],
  mode, hasSauce, hasVision
}
```

## 说明

- 反查没命中会自动用视觉模型（`mode=auto`）；`mode=search` 只反查、`mode=vision` 只用模型
- 不保存任何图片
- 免费额度：Vercel Hobby 每月 10 万次函数调用，个人够用

<!-- rebuild 1796533556177 -->
