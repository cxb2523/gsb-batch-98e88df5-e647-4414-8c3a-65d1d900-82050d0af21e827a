const htmlInput = document.getElementById("htmlInput");
const cssInput = document.getElementById("cssInput");

const preview = document.getElementById("preview");
const output = document.getElementById("output");

const renderButton = document.getElementById("renderButton");
const saveButton = document.getElementById("saveButton");

let renderedCanvas = null;

// Each render request gets a monotonically increasing token. Only the
// newest token is allowed to publish to the output panel, so a slow older
// render can never overwrite a newer one.
let renderToken = 0;

// The most recently started render, so Save PNG can await it when a
// request it triggered was superseded by a newer click.
let latestRender = null;

// True while the preview content and renderedCanvas do not match.
let previewDirty = true;

// Bumped whenever the editors change the preview markup. A render that
// finishes after the preview was edited again must not claim to be clean.
let previewRevision = 0;

function updatePreview() {
    preview.innerHTML = htmlInput.value;

    let oldStyle =
        document.getElementById("userStyles");

    if (oldStyle) {
        oldStyle.remove();
    }

    const style = document.createElement("style");

    style.id = "userStyles";
    style.textContent = cssInput.value;

    document.head.appendChild(style);

    previewDirty = true;
    previewRevision++;
}

htmlInput.addEventListener(
    "input",
    updatePreview
);

cssInput.addEventListener(
    "input",
    updatePreview
);

function startRender() {
    updatePreview();

    const token = ++renderToken;
    const revision = previewRevision;

    // The preview markup is committed synchronously above, so the
    // measurements inside DOMRander match what the browser displays.
    const promise = DOMRander.toCanvas(
        preview,
        {
            scale: 2,
            backgroundColor: null
        }
    ).then(canvas => {
        if (token !== renderToken) {
            // A newer render started while this one was decoding images
            // or drawing. Drop this result instead of showing stale
            // output or letting it overwrite a newer canvas.
            return null;
        }

        renderedCanvas = canvas;

        // If the preview was edited while this render was in flight,
        // this canvas no longer matches it: keep the dirty flag so
        // Save PNG regenerates instead of exporting stale pixels.
        previewDirty = revision !== previewRevision;

        output.innerHTML = "";
        output.appendChild(canvas);

        return canvas;
    });

    latestRender = {
        token,
        promise
    };

    return promise;
}

renderButton.addEventListener(
    "click",
    async () => {
        const token = renderToken + 1;

        try {
            await startRender();
        } catch (error) {
            // A failed render may only report itself if it is still the
            // newest request; otherwise a stale error would hide the
            // results of a newer render.
            if (token === renderToken) {
                console.error(error);

                output.innerHTML =
                    `<pre class="error">${error.message}</pre>`;
            }
        }
    }
);

saveButton.addEventListener(
    "click",
    async () => {
        try {
            let canvas = null;

            if (!previewDirty && renderedCanvas) {
                canvas = renderedCanvas;
            } else {
                canvas = await startRender();

                // Superseded requests return null. Follow the newest
                // render until one is published, so the export always
                // matches the preview currently on screen.
                let guard = 0;

                while (!canvas && latestRender && guard++ < 20) {
                    canvas = await latestRender.promise;
                }
            }

            if (!canvas) {
                return;
            }

            // Read the canvas produced for the current preview, never a
            // leftover from an earlier round.
            const link =
                document.createElement("a");

            link.download =
                `DOMRander-${Date.now()}.png`;

            link.href =
                canvas.toDataURL(
                    "image/png"
                );

            link.click();
        } catch (error) {
            console.error(error);

            output.innerHTML =
                `<pre class="error">${error.message}</pre>`;
        }
    }
);

updatePreview();