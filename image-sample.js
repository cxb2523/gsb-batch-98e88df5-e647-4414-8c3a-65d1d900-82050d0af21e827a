/*
 * Image-rendering sample driver.
 *
 * Wiring shown here mirrors app.js: a render token discards stale results
 * and Save PNG always exports the canvas that matches the current preview.
 */
(function () {
    "use strict";

    const scene = document.getElementById("scene");
    const outputWrap = document.getElementById("output-wrap");
    const statusEl = document.getElementById("status");
    const renderButton = document.getElementById("render");
    const saveButton = document.getElementById("save");
    const burstButton = document.getElementById("burst");

    let renderedCanvas = null;
    let renderToken = 0;
    let latestRender = null;
    let dirty = true;

    function setStatus(text) {
        statusEl.textContent = text;
    }

    function renderNow() {
        const token = ++renderToken;
        dirty = true;

        const promise = DOMRander.toCanvas(scene, {
            scale: 2,
            backgroundColor: "#ffffff"
        }).then(canvas => {
            if (token !== renderToken) {
                // A newer request superseded this one; never publish it.
                return null;
            }

            renderedCanvas = canvas;
            dirty = false;

            outputWrap.innerHTML = "";
            outputWrap.appendChild(canvas);

            setStatus(
                `rendered ${canvas.width}×${canvas.height} (token ${token})`
            );

            return canvas;
        });

        latestRender = { token, promise };

        return promise;
    }

    renderButton.addEventListener("click", async () => {
        try {
            await renderNow();
        } catch (error) {
            setStatus("render failed: " + error.message);
            console.error(error);
        }
    });

    burstButton.addEventListener("click", async () => {
        // Fire several renders back-to-back without awaiting in between.
        // Only the last token may publish; earlier resolutions are dropped.
        const results = [];

        for (let i = 0; i < 5; i++) {
            results.push(renderNow().catch(error => String(error)));
        }

        const settled = await Promise.all(results);

        const published = settled.filter(Boolean);

        setStatus(
            published.length === 1
                ? `burst done: only 1 of 5 published (token ${renderToken})`
                : `burst done: ${published.length} published (unexpected)`
        );
    });

    saveButton.addEventListener("click", async () => {
        try {
            let canvas = null;

            if (!dirty && renderedCanvas) {
                canvas = renderedCanvas;
            } else {
                canvas = await renderNow();

                if (!canvas) {
                    canvas = await latestRender.promise;
                }
            }

            if (!canvas) {
                return;
            }

            const link = document.createElement("a");

            link.download = `DOMRander-images-${Date.now()}.png`;
            link.href = canvas.toDataURL("image/png");
            link.click();

            setStatus(`saved ${canvas.width}×${canvas.height} PNG`);
        } catch (error) {
            setStatus("save failed: " + error.message);
            console.error(error);
        }
    });

    // Render once on load so the output panel is populated immediately.
    renderNow().catch(error => {
        setStatus("initial render failed: " + error.message);
        console.error(error);
    });

    // Swap the "cached image" cell between two bitmaps. Rendering twice
    // after a swap must show the new bitmap, never the cached old one.
    const swapButton = document.getElementById("swap");

    if (swapButton) {
        let useAlternate = false;

        swapButton.addEventListener("click", async () => {
            const target = document.getElementById("swap-target");
            const assets = window.__sampleAssets;

            if (!target || !assets) {
                return;
            }

            useAlternate = !useAlternate;

            target.src = useAlternate
                ? assets.alternate
                : assets.landscape;

            try {
                await renderNow();
            } catch (error) {
                setStatus("swap render failed: " + error.message);
            }
        });
    }

    // Expose helpers so the automated check can drive the page.
    window.__imageSample = {
        renderNow,
        getCanvas: () => renderedCanvas,
        getToken: () => renderToken,
        isDirty: () => dirty,
        scene,
        setSceneSrc(index, src) {
            const images = scene.querySelectorAll("img");
            const image = images[index];

            if (image) {
                image.src = src;
            }
        },
        removeImage(index) {
            const images = scene.querySelectorAll("img");
            const image = images[index];

            if (image) {
                image.remove();
            }
        }
    };
})();
