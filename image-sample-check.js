/*
 * Self-check for the image rendering sample page.
 *
 * Runs pixel-level assertions against DOMRander using solid-colour
 * data-URL images (so colours are exact), plus cache and export checks.
 * Click "Run self-check" in image-sample.html to execute it.
 */
(function () {
    "use strict";

    const results = [];

    function record(name, ok, detail) {
        results.push({
            name,
            ok: Boolean(ok),
            detail: detail === undefined ? "" : String(detail)
        });
    }

    const SVG_HEAD =
        "<svg xmlns='http://www.w3.org/2000/svg' width='%W' height='%H'>";
    const SVG_TAIL = "</svg>";

    function svgUrl(width, height, body) {
        // Single quotes survive encodeURIComponent, and the generated
        // markup quotes src with single quotes, so escape them too.
        const payload = encodeURIComponent(
            SVG_HEAD.replace("%W", width).replace("%H", height) +
                body +
                SVG_TAIL
        ).replace(/'/g, "%27");

        return "data:image/svg+xml," + payload;
    }

    // 200×100, red left half, blue right half.
    const REDBLUE_URL = svgUrl(
        200,
        100,
        "<rect width='100' height='100' fill='#ff0000'/>" +
            "<rect x='100' width='100' height='100' fill='#0000ff'/>"
    );

    const GREEN_URL = svgUrl(
        40,
        40,
        "<rect width='40' height='40' fill='#00cc00'/>"
    );

    const YELLOW_URL = svgUrl(
        40,
        40,
        "<rect width='40' height='40' fill='#ffdd00'/>"
    );

    const CYAN_URL = svgUrl(
        40,
        40,
        "<rect width='40' height='40' fill='#00cccc'/>"
    );

    function pixel(canvas, x, y) {
        const ctx = canvas.getContext("2d");
        const data = ctx.getImageData(
            Math.round(x),
            Math.round(y),
            1,
            1
        ).data;

        return Array.prototype.slice.call(data);
    }

    function classify(data) {
        if (data[3] < 20) {
            return "transparent";
        }

        const r = data[0];
        const g = data[1];
        const b = data[2];

        if (r > 235 && g > 235 && b > 235) {
            return "white";
        }

        if (r > 180 && g < 100 && b < 100) {
            return "red";
        }

        if (b > 180 && r < 100 && g < 100) {
            return "blue";
        }

        if (g > 150 && r < 100 && b < 100) {
            return "green";
        }

        if (r > 200 && g > 180 && b < 120) {
            return "yellow";
        }

        return "other(" + r + "," + g + "," + b + "," + data[3] + ")";
    }

    function box(fit, position) {
        return (
            "<div style='width:150px;height:96px'>" +
            "<img style='display:block;width:150px;height:96px;object-fit:" +
            fit +
            (position ? ";object-position:" + position : "") +
            "' src='" +
            REDBLUE_URL +
            "'>" +
            "</div>"
        );
    }

    function waitFor(image) {
        return new Promise(function (resolve) {
            if (image.complete) {
                resolve();
                return;
            }

            image.onload = resolve;
            image.onerror = resolve;
        });
    }

    async function run() {
        results.length = 0;

        const host = document.getElementById("check-host");

        // -------------------------------------------------- object-fit
        host.innerHTML =
            "<div id='ck-fit' style='width:150px;background:#fff'>" +
            box("fill") +
            box("contain") +
            box("cover") +
            box("cover", "right top") +
            box("none") +
            "</div>";

        const fitCanvas = await DOMRander.toCanvas(
            document.getElementById("ck-fit"),
            { scale: 1, backgroundColor: "#ffffff" }
        );

        record(
            "object-fit fill: left is red",
            classify(pixel(fitCanvas, 3, 48)) === "red",
            classify(pixel(fitCanvas, 3, 48))
        );
        record(
            "object-fit fill: right is blue",
            classify(pixel(fitCanvas, 147, 48)) === "blue",
            classify(pixel(fitCanvas, 147, 48))
        );

        record(
            "object-fit contain: letterbox is white",
            classify(pixel(fitCanvas, 75, 100)) === "white",
            classify(pixel(fitCanvas, 75, 100))
        );
        record(
            "object-fit contain: image is centred",
            classify(pixel(fitCanvas, 40, 144)) === "red" &&
                classify(pixel(fitCanvas, 110, 144)) === "blue",
            classify(pixel(fitCanvas, 40, 144)) +
                "/" +
                classify(pixel(fitCanvas, 110, 144))
        );

        record(
            "object-fit cover: no letterbox",
            classify(pixel(fitCanvas, 75, 195)) !== "white",
            classify(pixel(fitCanvas, 75, 195))
        );
        record(
            "object-fit cover: crops sides",
            classify(pixel(fitCanvas, 40, 240)) === "red",
            classify(pixel(fitCanvas, 40, 240))
        );

        record(
            "object-position right top: right edge is blue",
            classify(pixel(fitCanvas, 147, 300)) === "blue",
            classify(pixel(fitCanvas, 147, 300))
        );

        record(
            "object-fit none: keeps natural size",
            classify(pixel(fitCanvas, 75, 386)) !== "white",
            classify(pixel(fitCanvas, 75, 386))
        );

        // ------------------------------------- radius / opacity / inline
        host.innerHTML =
            "<div id='ck-style' style='width:320px;background:#fff;padding:10px'>" +
            "<img style='display:block;width:120px;height:120px;border-radius:60px;object-fit:cover' src='" +
            GREEN_URL +
            "'>" +
            "<img style='display:block;width:60px;height:60px;opacity:.5' src='" +
            GREEN_URL +
            "'>" +
            "<img style='display:inline-block;width:40px;height:40px;vertical-align:middle' src='" +
            YELLOW_URL +
            "'><span>text</span>" +
            "</div>";

        const styleCanvas = await DOMRander.toCanvas(
            document.getElementById("ck-style"),
            { scale: 1, backgroundColor: "#ffffff" }
        );

        record(
            "border-radius: corner clipped",
            classify(pixel(styleCanvas, 12, 12)) === "white",
            classify(pixel(styleCanvas, 12, 12))
        );
        record(
            "border-radius: centre drawn",
            classify(pixel(styleCanvas, 70, 70)) === "green",
            classify(pixel(styleCanvas, 70, 70))
        );

        const faded = pixel(styleCanvas, 40, 145);

        record(
            "opacity .5: blended toward white",
            faded[0] > 100 &&
                faded[0] < 210 &&
                faded[1] > 180 &&
                faded[2] > 100 &&
                faded[2] < 210,
            faded.join(",")
        );

        record(
            "inline image drawn in text flow",
            classify(pixel(styleCanvas, 30, 210)) === "yellow",
            classify(pixel(styleCanvas, 30, 210))
        );

        // ------------------------------------------- broken image resilience
        host.innerHTML =
            "<div id='ck-broken' style='width:220px;background:#fff;padding:6px'>" +
            "<img style='display:block;width:100px;height:60px' src='" +
            GREEN_URL +
            "'>" +
            "<img style='display:block;width:100px;height:60px' src='https://example.invalid/missing.png'>" +
            "<img style='display:block;width:100px;height:60px' src='data:image/svg+xml,%3Cnot-valid'>" +
            "<span style='display:block;height:20px;background:#ffdd00'>still rendered</span>" +
            "</div>";

        const brokenCanvas = await DOMRander.toCanvas(
            document.getElementById("ck-broken"),
            { scale: 1, backgroundColor: "#ffffff" }
        );

        record(
            "broken image: healthy sibling still drawn",
            classify(pixel(brokenCanvas, 40, 30)) === "green",
            classify(pixel(brokenCanvas, 40, 30))
        );
        record(
            "broken image: box left empty, render continued",
            classify(pixel(brokenCanvas, 40, 100)) === "white" &&
                classify(pixel(brokenCanvas, 40, 196)) === "yellow",
            classify(pixel(brokenCanvas, 40, 100)) +
                "/" +
                classify(pixel(brokenCanvas, 40, 196))
        );

        // ------------------------------------------------- transforms
        host.innerHTML =
            "<div id='ck-transform' style='width:260px;height:220px;background:#fff;position:relative'>" +
            "<img id='ck-rot' style='position:absolute;left:80px;top:80px;width:100px;height:50px;transform:rotate(30deg)' src='" +
            GREEN_URL +
            "'>" +
            "</div>";

        const transformRoot =
            document.getElementById("ck-transform");
        const transformImage =
            document.getElementById("ck-rot");

        const rootRect =
            transformRoot.getBoundingClientRect();
        const browserRect =
            transformImage.getBoundingClientRect();

        const transformCanvas = await DOMRander.toCanvas(
            transformRoot,
            { scale: 1, backgroundColor: "#ffffff" }
        );

        let minX = 1e9;
        let minY = 1e9;
        let maxX = -1e9;
        let maxY = -1e9;

        const transformData = transformCanvas
            .getContext("2d")
            .getImageData(
                0,
                0,
                transformCanvas.width,
                transformCanvas.height
            ).data;

        for (let y = 0; y < transformCanvas.height; y++) {
            for (let x = 0; x < transformCanvas.width; x++) {
                const i = (y * transformCanvas.width + x) * 4;

                if (
                    transformData[i + 3] > 10 &&
                    !(
                        transformData[i] > 240 &&
                        transformData[i + 1] > 240 &&
                        transformData[i + 2] > 240
                    )
                ) {
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
        }

        const inkWidth = maxX - minX + 1;
        const inkHeight = maxY - minY + 1;
        const inkLeft = minX + rootRect.left;
        const inkTop = minY + rootRect.top;

        record(
            "transform: rotated image drawn once (width)",
            Math.abs(inkWidth - browserRect.width) <= 6,
            "ink " +
                inkWidth +
                " vs browser " +
                browserRect.width.toFixed(1)
        );
        record(
            "transform: rotated image drawn once (height)",
            Math.abs(inkHeight - browserRect.height) <= 6,
            "ink " +
                inkHeight +
                " vs browser " +
                browserRect.height.toFixed(1)
        );
        record(
            "transform: rotated image in the right place",
            Math.abs(inkLeft - browserRect.left) <= 8 &&
                Math.abs(inkTop - browserRect.top) <= 8,
            "ink " +
                inkLeft.toFixed(0) +
                "," +
                inkTop.toFixed(0) +
                " vs browser " +
                browserRect.left.toFixed(0) +
                "," +
                browserRect.top.toFixed(0)
        );

        // ------------------------------------------------- image cache
        const NativeImage = window.Image;
        let constructed = 0;

        window.Image = function () {
            constructed++;
            return new NativeImage();
        };
        window.Image.prototype = NativeImage.prototype;

        try {
            host.innerHTML =
                "<div id='ck-cache' style='width:200px;height:88px;background:#fff;padding:4px'>" +
                "<img id='ck-cache-img' style='display:block;width:80px;height:80px;object-fit:cover' src='" +
                CYAN_URL +
                "'>" +
                "</div>";

            const cacheRoot =
                document.getElementById("ck-cache");
            const cacheImage =
                document.getElementById("ck-cache-img");

            await waitFor(cacheImage);

            const firstCount = constructed;

            const cacheCanvas1 = await DOMRander.toCanvas(
                cacheRoot,
                { scale: 1, backgroundColor: "#ffffff" }
            );

            record(
                "cache: first render draws image",
                classify(pixel(cacheCanvas1, 40, 44)) ===
                    "other(0,204,204,255)",
                classify(pixel(cacheCanvas1, 40, 44))
            );
            record(
                "cache: first render adds no extra download",
                constructed === firstCount,
                "constructed " + constructed
            );

            const secondCount = constructed;

            await DOMRander.toCanvas(cacheRoot, {
                scale: 1,
                backgroundColor: "#ffffff"
            });

            record(
                "cache: second render reuses decode",
                constructed === secondCount,
                "constructed " + constructed
            );

            cacheImage.src = GREEN_URL;
            await waitFor(cacheImage);

            const changedCanvas = await DOMRander.toCanvas(
                cacheRoot,
                { scale: 1, backgroundColor: "#ffffff" }
            );

            record(
                "cache: src change does not reuse old bitmap",
                classify(pixel(changedCanvas, 40, 44)) === "green",
                classify(pixel(changedCanvas, 40, 44))
            );
            record(
                "cache: src change adds no extra download",
                constructed === secondCount,
                "constructed " + constructed
            );

            cacheImage.remove();

            const removedCanvas = await DOMRander.toCanvas(
                cacheRoot,
                { scale: 1, backgroundColor: "#ffffff" }
            );

            record(
                "cache: removed element's old image is not drawn",
                classify(pixel(removedCanvas, 40, 44)) === "white",
                classify(pixel(removedCanvas, 40, 44))
            );

            const freshImage = document.createElement("img");

            freshImage.style.cssText =
                "display:block;width:80px;height:80px;object-fit:cover";
            freshImage.src = GREEN_URL;

            cacheRoot.appendChild(freshImage);

            await waitFor(freshImage);

            const beforeReadd = constructed;

            const readdedCanvas = await DOMRander.toCanvas(
                cacheRoot,
                { scale: 1, backgroundColor: "#ffffff" }
            );

            record(
                "cache: re-added image is drawn (entry was dropped)",
                classify(pixel(readdedCanvas, 40, 44)) === "green",
                classify(pixel(readdedCanvas, 40, 44))
            );
            record(
                "cache: re-added image adds no extra download",
                constructed === beforeReadd,
                "before " +
                    beforeReadd +
                    " after " +
                    constructed
            );
        } finally {
            window.Image = NativeImage;
        }

        // --------------------------------------- export / token contract
        const sample = window.__imageSample;

        if (sample) {
            const output = document.getElementById("output-wrap");
            const visible = output.querySelector("canvas");

            const nativeToDataURL =
                HTMLCanvasElement.prototype.toDataURL;
            let exported = null;

            HTMLCanvasElement.prototype.toDataURL = function () {
                exported = this;
                return nativeToDataURL.apply(this, arguments);
            };

            try {
                // Make the preview stale so Save must re-render first.
                const scene = sample.scene;
                const probe = document.createElement("span");

                probe.textContent = "stale";
                probe.style.display = "block";
                probe.style.height = "10px";
                scene.appendChild(probe);

                const saved = await new Promise(function (resolve) {
                    const button =
                        document.getElementById("save");

                    // The <a download> click is harmless in headless.
                    button.click();
                    setTimeout(resolve, 250);
                });

                record(
                    "save: exports the canvas currently in the preview panel",
                    exported === output.querySelector("canvas"),
                    exported ? "matched" : "no toDataURL call"
                );

                probe.remove();
            } finally {
                HTMLCanvasElement.prototype.toDataURL =
                    nativeToDataURL;
            }
        } else {
            record("save: sample driver not available", false, "missing");
        }

        host.innerHTML = "";

        const passed = results.filter(r => r.ok).length;

        const summary =
            (passed === results.length ? "PASS" : "FAIL") +
            " " +
            passed +
            "/" +
            results.length;

        const lines = results.map(function (r) {
            return (r.ok ? "✓ " : "✗ ") + r.name + (r.detail ? "  [" + r.detail + "]" : "");
        });

        return { summary, lines };
    }

    function wire() {
        const button = document.getElementById("selfcheck");
        const out = document.getElementById("check-out");

        if (!button || !out) {
            return;
        }

        let host = document.getElementById("check-host");

        if (!host) {
            host = document.createElement("div");
            host.id = "check-host";
            host.style.cssText =
                "position:absolute;left:-10000px;top:0";
            document.body.appendChild(host);
        }

        button.addEventListener("click", async function () {
            out.textContent = "running…";

            try {
                const { summary, lines } = await run();

                out.textContent =
                    summary +
                    "\n" +
                    lines.join("\n");
            } catch (error) {
                out.textContent =
                    "SELF-CHECK ERROR: " +
                    (error && error.stack ? error.stack : error);
            }
        });
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", wire);
    } else {
        wire();
    }
})();
