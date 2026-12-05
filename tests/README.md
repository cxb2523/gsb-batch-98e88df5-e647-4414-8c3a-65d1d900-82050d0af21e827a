# PhotoWeaver 工作区 — 模块与验证说明

`index.html` 是一个**可直接双击打开**（`file://`）的单页本地图像擦除工作区，
不依赖任何网络资源、npm 包或构建步骤。所有图像处理都在浏览器本地完成。

## 目录结构

```
index.html              页面结构 + 样式 + 控件（直接打开即可用）
js/
  pw-mask.js            【区域蒙版模块】区域模型、画笔胶囊/多边形光栅化、
                        多区域并集（max 覆盖）、统计。DOM-free，UMD，可被 Node require。
  pw-view.js            【画布缩放模块】ViewTransform 纯坐标变换（图像像素 ↔
                        画布 CSS 像素，含 fit / zoom / pan / 锚点缩放）+
                        CanvasViewport（DPR backing store、ResizeObserver）。
  pw-export.js         【导出合成模块】原分辨率 RGBA 合成：多源 BFS 传播周边
                        颜色 + 自适应扩散平滑；renderExportCanvas / Blob / 下载。
  pw-app.js             控制器：DOM 绑定、指针/滚轮/键盘/拖放、历史栈、
                        位图与蒙版缓冲生命周期、window.PhotoWeaver 脚本入口。
tests/
  make-samples.mjs      用零依赖 PNG 编码器生成自造样例图（tests/samples/）
  lib/png.mjs           零依赖 PNG 编解码（验证导出的真实 PNG 像素）
  verify-core.mjs       Node 纯模块断言（19 项）
  verify-browser.mjs    CDP 驱动真实 Chrome/Chromium 的端到端验证（60+ 项）
  serve.mjs             可选的零依赖静态服务器（node tests/serve.mjs [port]）
  samples/              生成的样例 PNG + samples.json 元数据
```

三个核心模块都是 UMD：浏览器里挂为 `window.PWMask / PWView / PWExport`，
Node 里 `require('./js/pw-mask.js')` 即可独立验证，不碰 DOM。

## 核心不变量

1. **区域坐标永远是原图像素坐标**（原点左上、y 向下）。每个 region 的
   stroke 存 `points:[{x,y}]` 与 `radius`（图像 px）。屏幕坐标只在事件
   发生时通过 `ViewTransform` 即时换算。因此调整画笔大小、缩放、平移、
   窗口/面板尺寸变化、切换图片，都不会让已圈区域错位。
2. **蒙版缓冲恒为 `imageWidth × imageHeight`**。结构性变更（增/删/撤销/
   清空）后，union mask 一律由 `PWMask.rasterizeRegions(regions, w, h)`
   重建；绘制中的笔画用增量 stamp 实时反馈，提交/取消后重建。
3. **切换图片或清空**走 `_installSource` / `clearImage` →
   `_releaseSourceBuffers()`：关闭 `ImageBitmap`、`revokeObjectURL`、
   把 source/overlay canvas 的宽高置 0（释放 backing store）、清零 mask、
   清空 regions 与历史栈。新图的 mask 尺寸等于新图尺寸且全零。
4. **导出不降采样**：输出 canvas 严格为原图 W×H；非蒙版像素逐字节复制
   源像素（测试中有通道级断言）；蒙版像素用周边上下文填充
   （BFS 最近邻颜色传播 + 自适应 4 邻域扩散，确定性、无随机数）。

## 脚本调用入口 `window.PhotoWeaver`

页面加载后 `window.PhotoWeaver`（别名 `window.pw`）就是 live app 实例；
三个模块同时挂在 `window.PWMask / PWView / PWExport`。

```js
// 载入本地样例（三选一；File 来自 <input type=file> 或拖放）
await PhotoWeaver.loadImageFile(file);                 // File/Blob，走 createImageBitmap
await PhotoWeaver.loadImageDataURL(pngDataUrl);       // data: URL（自动化最方便）
await PhotoWeaver.loadImageURL('http://127.0.0.1/x.png'); // 跨域需 CORS
PhotoWeaver.loadImageRGBA(320, 200, rgbaUint8Clamped);   // 直接喂像素
PhotoWeaver.loadSample();                             // 内置程序化示例

// 区域（坐标均为原图像素；radius 为图像像素半径）
PhotoWeaver.addRegion([[50,70],[190,70]], 14);       // 画笔折线区域
PhotoWeaver.addRegion([[120,30],[120,130]], 14, { color:'#4cc9f0', id:'r2' });
PhotoWeaver.addRegion([[180,120]], 20);              // 单点 = 圆点笔触
PhotoWeaver.addPolygonRegion([[10,10],[50,10],[50,50],[10,50]]); // 实心多边形
PhotoWeaver.removeRegion('r2');                       // 删除指定区域
PhotoWeaver.undoLastRegion();                         // 撤销最后一个区域
PhotoWeaver.undo(); PhotoWeaver.redo();               // 快照历史（含清空操作）
PhotoWeaver.clearRegions();                           // 清空区域（可 Ctrl+Z 恢复）
PhotoWeaver.clearImage();                             // 移除图片并释放全部缓冲

// 画笔 / 视图
PhotoWeaver.setBrushSize(26);                         // 屏幕 CSS 像素直径（当前缩放）
PhotoWeaver.currentBrushRadiusImage();                // 对应的原图半径
PhotoWeaver.setZoom(scale);                           // 绝对 scale（CSS px / 图像 px）
PhotoWeaver.setZoomMultiplier(2.5);                   // 相对 fit 的倍数
PhotoWeaver.zoomByFactor(1.25, {x,y});                // 以某视图点为锚缩放
PhotoWeaver.fitView();
PhotoWeaver.imageToView(x, y);  PhotoWeaver.viewToImage(vx, vy);
PhotoWeaver.imageToScreen(x, y); // -> 客户端坐标（可直接给 CDP Input 事件）
PhotoWeaver.screenToImage(clientX, clientY);

// 状态 / 蒙版 / 导出
PhotoWeaver.getState();          // 尺寸、缩放、全部区域（含原图坐标）、mask 统计、历史
PhotoWeaver.getMaskData();       // union coverage Uint8Array（长度 W*H）副本
PhotoWeaver.getSourceImageData();
PhotoWeaver.exportCanvas();      // 原尺寸合成后的 <canvas>
await PhotoWeaver.exportDataURL('image/png');   // 或 'image/jpeg'（自动 flatten 白底）
await PhotoWeaver.exportBlob('image/png');
PhotoWeaver.downloadExport('png');              // 触发浏览器下载
PhotoWeaver.verifyExport({ smooth: 26 });       // {width,height,untouchedMismatches,
                                                //  maskedChanged,maskedTotal,...}
PhotoWeaver.onChange((kind, payload, app) => {});
```

DOM 控件也都有稳定 id，可供真实 UI 自动化使用：
`#file-input`、`#open-btn`、`#sample-btn`、`#empty-open-btn`、`#empty-sample-btn`、
`#tool-brush`、`#tool-pan`、`#brush-size`、`#zoom-in-btn`、`#zoom-out-btn`、
`#zoom-fit-btn`、`#zoom-label`、`#region-list`、`#region-count`、`#undo-btn`、
`#redo-btn`、`#clear-btn`、`#export-png-btn`、`#export-jpg-btn`、`#stage`。

快捷键：`B` 画笔、`H/V` 抓手、`空格+拖动` 临时平移、滚轮以光标为锚缩放、
`+/-/0` 缩放/适应、`[` `]` 笔刷大小、`Ctrl+Z` 撤销、`Ctrl+Shift+Z`/`Ctrl+Y` 重做、
`Ctrl+S` 导出 PNG、`Delete` 删除选中区域（否则撤销）。

## 运行验证

需要 Node.js ≥ 18（开发机使用 v24）。浏览器 E2E 会自动查找
`CHROME_BIN`、Playwright 自带的 Chromium（`%LOCALAPPDATA%\ms-playwright\chromium-*\chrome-win64\chrome.exe`，
也会扫描 `C:\Users\*\...`）、或系统 Chrome/Edge；可用 `CHROME_BIN=...` 覆盖，
`CDP_PORT=9331` 改端口。

```bash
npm test                      # 生成样例 + 纯模块断言 + 真实浏览器 E2E（推荐）
# 或分步：
node tests/make-samples.mjs   # 生成 tests/samples/sample-a.png (240x160) 与 sample-b.png (320x200)
node tests/verify-core.mjs   # 19 项模块级断言
node tests/verify-browser.mjs # 60+ 项 CDP 端到端断言（含真实 file input 与鼠标拖拽）
node tests/serve.mjs 8123     # 可选：http://127.0.0.1:8123/index.html
```

E2E 覆盖任务点名的四个场景：

1. **多区域叠加**：3 个区域（十字交叉 + 独立圆点），断言交叉像素存在、
   union 计数 < 各区域之和且包含所有 constituent 像素。
2. **缩放后坐标映射**：缩放 2× 后 image↔view 往返误差 < 1e-6、锚点稳定；
   用 `Emulation.setDeviceMetricsOverride` 把视口改成 1000×720 触发
   ResizeObserver，再次往返一致；缩放/ resize 前后蒙版哈希与区域数不变。
   另用 CDP 真实鼠标事件拖拽，断言落点映射回 `(28,26)→(64,46)`。
3. **切图后旧蒙版不残留**：通过 `DOM.setFileInputFiles` 真实选择
   sample-a 画区域，再真实选择 sample-b；断言区域数 0、mask 长度 320×200
   且全零、导出 PNG 与 sample-b 解码后**逐字节相同**；`clearImage()` 后
   source/overlay canvas 宽高归 0、mask 回到 1 字节占位、空状态重现。
4. **导出尺寸与原图一致**：在 sample-b 黄色 blob 上圈区域，浏览器导出
   PNG 经 Node 解码断言 320×200；蒙版外所有通道与样例一致（0 差异），
    blob 中心不再是黄色而被周边棋盘格上下文填充；JPEG data URL 正常。

运行结束会在 `../temp/pw-workspace.png`（attempt 临时目录）保存一张
多区域演示截图。

## 自行构造样例图片验证

任意 PNG/JPEG/WebP 均可：UI 的「打开图片」、拖放，或
`PhotoWeaver.loadImageDataURL('data:image/png;base64,'+b64)`。
也可以直接用 `PhotoWeaver.loadImageRGBA(w,h,new Uint8ClampedArray(rgba))`
喂程序化像素，无需编解码。
