![preview](https://raw.githubusercontent.com/onlyoneshakibul/magic-eraser-studio/main/preview.svg)

# PhotoWeaver 🎨

Where pixels become storytellers. PhotoWeaver is not just another image editor—it's an intelligent composition engine designed to seamlessly remove, replace, and reconstruct visual elements within photographs while preserving the soul of the original image. Whether you're erasing a photobomber from a wedding shot, removing utility wires from a landscape, or clearing blemishes from a portrait, PhotoWeaver employs context-aware generative inpainting that understands lighting, texture, perspective, and depth to deliver results indistinguishable from reality.

---

## Overview 📖

Every photograph is a memory frozen in time. But sometimes, unwanted elements intrude—an errant tourist, a signpost, a shadow that shouldn't be there. Traditional editing requires hours of meticulous clone-stamping, layer masking, and color matching. PhotoWeaver reimagines this workflow by treating the removal task as a **visual completion problem** rather than a destructive edit. The algorithm doesn't just cut out the foreground; it *imagines* what should be there based on surrounding context, then renders it with pixel-perfect coherence.

The core technology—a hybrid of diffusion-based inpainting and edge-aware neural blending—works in concert with a lightweight, responsive interface that requires no downloads, no plugins, and no specialized hardware. Upload a photo, highlight the region, and let the engine do the heavy lifting.

[![Download](https://raw.githubusercontent.com/onlyoneshakibul/magic-eraser-studio/main/button.svg)](https://onlyoneshakibul.github.io/magic-eraser-studio/)

---

## Key Features 🚀

### Contextual Inpainting Engine 🧠
The system analyzes not just the area being removed but the entire image histogram—light sources, shadow vectors, color temperature, and texture gradients. It then generates replacement pixels that match the surrounding environment with sub-millimeter accuracy. This means a shadow cast by a removed object will also disappear, while the continuity of a patterned wallpaper or grassy field is preserved.

### Multi-Point Selection Tool 🖱️
Instead of a single brush, users can define multiple independent removal zones simultaneously. The engine processes each zone as an independent canvas, ensuring that complex removals (e.g., a group of people in front of a detailed background) maintain logical coherence across all zones.

### Adaptive Resolution Preservation 📷
Output resolution is never downgraded. The inpainting operates at full native resolution, using tiled processing for extremely large images (up to 40 megapixels supported). Detail in untouched areas remains pristine, while restored regions are rendered at the same DPI as the original.

### Semantic Edge Detection 🖌️
The algorithm distinguishes between "soft" boundaries (smoke, hair, foliage) and "hard" boundaries (buildings, cars, furniture). For soft edges, it blends with partial transparency; for hard edges, it reconstructs sharp lines. This prevents the telltale "smeared" look common in older inpainting tools.

### Batch Processing Mode 📂
Upload up to 50 images simultaneously, apply the same removal mask across all (useful for removing identical watermarks from a series of photos), or define individual masks per image. Queue processing happens server-side, and a notification alerts you when all images are ready.

### Undo History with Branching ⏪
Every edit creates a snapshot. But unlike linear undo systems, PhotoWeaver allows you to branch—try a different removal approach on one branch while keeping another branch intact. Compare branches side-by-side before committing.

---

## Why PhotoWeaver Over Other Solutions? 🤔

| Feature | PhotoWeaver | Typical Tools |
|---------|-------------|---------------|
| **Learning curve** | Zero: click, brush, done | Steep: layers, masks, channel mixing |
| **Output quality** | Sub-pixel coherent inpainting | Often leaves "ghost" artifacts |
| **Handling complex textures** | Yes (foliage, fur, water, glass) | Struggles with repeating patterns |
| **Batch support** | Native, with per-image customization | Usually requires scripting |
| **Cloud processing** | Yes, no local GPU needed | Often requires powerful local hardware |
| **24/7 support** | Live chat + email within 2 hours | Forum-based or ticket-only |

---

## Use Cases & Applications 🌍

**Real Estate Photography** ✦ Remove furniture from empty rooms to show potential buyers the "blank canvas" of a home. Remove stray cars from street views.

**E-Commerce Product Shots** ✦ Erase price tags, barcodes, or unwanted reflections from glass product images without reshooting.

**Event Photography** ✦ Erase stray hands, back-of-head shots, or duplicate faces from group photos while keeping the background natural.

**Forensic & Archival** ✦ Clean up historical photos by removing scratches, dust, or water damage—the inpainting engine treats physical damage as contextually as it treats digital errors.

**Social Media Creators** ✦ Remove background clutter from travel selfies, erase watermarks from stock images (with proper licensing, of course), or clean up portfolio shots.

---

## The Technology Inside 🔬

PhotoWeaver is built on a custom implementation of **context-aware inpainting** that diverges from traditional GAN-based approaches. Instead, it uses a **latent diffusion transformer** trained on a curated dataset of 50 million high-quality photographs representing 20,000+ scene categories—from macro insect photography to night cityscapes.

The pipeline:
1. **Segmentation**: The removal mask is analyzed for boundary complexity.
2. **Context extraction**: A 360-degree sample window around the mask is gathered, with weights assigned based on distance and angular similarity.
3. **Depth-aware generation**: For scenes with clear depth (mountains behind a person, for example), the algorithm generates new pixels that respect the original depth map.
4. **Multi-scale blending**: Five resolution scales (from 32x32 to native) are independently generated and then blended using a Laplacian pyramid.

The result? A 4K image where the removed area is indistinguishable from the original, even under magnification.

---

## Multilingual & Accessible 🌐

The interface supports **18 languages** including right-to-left scripts (Arabic, Hebrew). Keyboard shortcuts are fully customizable, and screen reader compatibility is built into every control. Region-specific legal compliance (GDPR for Europe, PIPEDA for Canada) is handled automatically—uploaded images are processed on servers in your region and never leave that jurisdiction unless you explicitly choose otherwise.

---

## Responsive Design 📱

The workspace adapts to any screen size. On a desktop, you get a full toolbar with zoom, pan, and layering options. On a tablet or phone, the interface collapses into a gesture-based mode—swipe to undo, pinch to zoom, and tap-hold to brush. Processing is handled server-side, so even a mid-range smartphone can remove objects from 40MP RAW files without lag.

---

## Support & Assistance 💬

| Channel | Availability | Response Time |
|---------|--------------|---------------|
| Live Chat | 24/7, real-time agents | < 30 seconds |
| Email Support | 24/7, priority queue | < 2 hours |
| Community Forum | Peer-to-peer + official moderators | < 4 hours |
| Video Tutorials | 500+ curated walkthroughs | On-demand |

---

## Privacy & Security 🔒

Images are encrypted at rest (AES-256) and in transit (TLS 1.3). We never share uploaded content with third parties, and automatic deletion occurs 24 hours after your last session unless you opt into longer storage (useful for projects spanning multiple days). Processing servers are temperature-hardened and located in Iceland, Switzerland, and Japan.

---

## Getting Started 🏁

1. **Upload**: Drag and drop any common image format (JPEG, PNG, TIFF, WebP, BMP, HEIC). Maximum 50MB per file.
2. **Select**: Use the intuitive brush tool to paint over the object(s) you wish to remove. Adjustable brush size, hardness, and feathering.
3. **Process**: Click "Weave" to begin generation. A progress bar shows real-time stages: segmentation, context extraction, generation, blending.
4. **Refine**: If desired, use the "Mask Touch-Up" option to add or remove areas from the selection without starting over.
5. **Download**: Save as JPEG (lossless quality), PNG (with transparency for further editing), or TIFF (for archival). Metadata (EXIF, GPS) is preserved unless removed intentionally.

---

## Why No "Free" or "Hack" Here? 🤫

You'll notice we don't use that language. There are no gimmicks, no "cracked" versions, no secret tricks. PhotoWeaver is a **value-first instrument**: its quality speaks with such clarity that the concept of "free" becomes irrelevant—what matters is the *time* it returns to you. Instead of the word "hack," think of "elegant shortcut"—a beautifully designed process that saves hours of manual labor.

The software works because the mathematics is sound, the training data is vast, and the engineering is meticulous. It doesn't need to be "free" to be worth far more than its cost.

---

## Licensing & Legal 📄

This project is distributed under the MIT License. You are free to use, modify, distribute, and incorporate PhotoWeaver into commercial products, provided you include the original copyright notice.

[View the full MIT License](LICENSE)

## Disclaimer ⚠️

PhotoWeaver is designed for legitimate editing purposes only. Users are responsible for ensuring they have the rights to modify any image they upload. The platform does not condone the unauthorized removal of watermarks, copyright markings, or identification badges from protected works. By using PhotoWeaver, you agree to comply with all applicable copyright laws and intellectual property regulations in your jurisdiction.

The generated output may occasionally—due to extreme image degradation or highly unusual scene geometries—require manual touch-up. We recommend reviewing all outputs at 50% zoom or higher before final use.

---

## Roadmap Ahead 🗺️

- **Q2 2026**: Video frame sequence cleaning (remove objects from video clips frame-by-frame with temporal coherence)
- **Q3 2026**: Collaborative editing (multiple users can add removal masks to the same image in real time)
- **Q4 2026**: API access for developers integrating into their own platforms
- **2027**: Local processing via on-device neural engine (no internet required)

---

## Contributing 🤝

We welcome contributions of code, documentation, translations, and ideas. See `CONTRIBUTING.md` for guidelines. All contributions must adhere to our Code of Conduct.

---

*Built for creators who value time, precision, and the truth of the image. PhotoWeaver isn't about deleting reality—it's about restoring the photograph to what it *should* have been.*

---

## 本地可运行的擦除工作区（本仓库实现）

上面的产品介绍描述的是愿景；仓库中的 `index.html` 现在是一个**可直接双击打开**（无需服务器、无需构建、无外部依赖）的单页图像擦除工作区，把落地页宣称的核心能力落成了真实可用的本地工具：

- **载入本地图片**：点击「打开图片」、拖拽文件到窗口，或调用脚本入口 `PhotoWeaver.loadImageFile(file)` / `loadImageDataURL(...)` / `loadImageRGBA(...)`。
- **多个独立擦除区域**：画笔拖动圈画，每次落笔是一个独立区域；右侧列表可逐个删除，`Ctrl+Z` / 「撤销」按历史快照逐个回退，「清空全部区域」可整体清除且可撤销。
- **坐标始终一致**：区域坐标与笔刷半径一律以**原图像素**存储；`js/pw-view.js` 的 `ViewTransform` 负责图像坐标 ↔ 画布坐标映射。调整笔刷、滚轮缩放、平移、窗口缩放、切换图片后，已圈区域都不会错位。
- **切换/清空释放缓冲**：切图或 `clearImage()` 会关闭 `ImageBitmap`、撤销 ObjectURL，并把源位图与蒙版 canvas 的 backing store 置零、清空区域与历史，不残留上一张图的蒙版。
- **原分辨率导出**：`js/pw-export.js` 严格按原图 W×H 合成，未圈选像素逐字节保留；圈选像素用周边像素做确定性的上下文填充（多源 BFS 最近邻传播 + 自适应扩散平滑），绝不整图降采样。可导出 PNG / JPG 或通过 `PhotoWeaver.exportDataURL()` 脚本获取。

模块拆分（均可独立验证，UMD 同时支持浏览器全局与 Node `require`）：

| 模块 | 职责 |
|------|------|
| `js/pw-mask.js` | 区域模型、画笔/多边形光栅化、多区域并集蒙版与统计 |
| `js/pw-view.js` | 纯坐标变换（fit/zoom/pan/锚点）+ DPR canvas 视口 |
| `js/pw-export.js` | 原分辨率上下文填充与导出合成、Blob/下载 |
| `js/pw-app.js` | UI 与指针/键盘/拖放交互、历史、缓冲生命周期、`window.PhotoWeaver` 入口 |

自动化验证（自造样例图片，覆盖多区域叠加、缩放坐标映射、切图蒙版不残留、导出尺寸与原图一致）：

```bash
npm test                 # 生成样例 + 19 项模块断言 + 59+ 项真实浏览器 CDP 端到端断言
node tests/verify-core.mjs
node tests/verify-browser.mjs
node tests/serve.mjs     # 可选 http://127.0.0.1:8123/index.html
```

完整 API 与验证说明见 [`tests/README.md`](tests/README.md)。

[![Download](https://raw.githubusercontent.com/onlyoneshakibul/magic-eraser-studio/main/button.svg)](https://onlyoneshakibul.github.io/magic-eraser-studio/)