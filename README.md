# dom-rander

![Version](https://img.shields.io/badge/version-1.0.0-black)
![Language](https://img.shields.io/badge/language-JavaScript-yellow)
![Platform](https://img.shields.io/badge/platform-Browser-blue)
![Dependencies](https://img.shields.io/badge/dependencies-None-success)
![RTL](https://img.shields.io/badge/RTL-Persian%20%2F%20Arabic-purple)
![Canvas](https://img.shields.io/badge/output-HTML%20Canvas-orange)
![License](https://img.shields.io/badge/license-Custom%20%2F%20Proprietary-red)

<img width="1671" height="836" alt="DOMRander - A lightweight, dependency-free DOM" src="https://github.com/user-attachments/assets/400673c6-6cf2-4a9c-b387-90d9a71da932" />

## Features

* HTML to Canvas rendering
* Image rendering (`<img>`)
* `object-fit`: `fill`, `contain`, `cover`, `none`, `scale-down`
* `object-position` (keywords, percentages and pixels)
* Image clipping with `border-radius`
* Persian and Arabic text support
* RTL and LTR text direction
* Mixed RTL/LTR content
* Unicode and special characters
* Browser font rendering
* Background colors
* Linear gradients
* Borders
* Border radius
* Box shadows
* Opacity
* CSS transforms
* Basic overflow clipping
* PNG export
* Blob export
* Dependency-free
* Browser-based
* Simple API
* Built-in playground for testing
* Image sample page with a built-in self-check

## Why DOMRander?

DOM-to-image rendering can become especially difficult when working with Persian and Arabic text.

Rendering text character by character can break Arabic shaping, joining behavior, and bidirectional text layout.

DOMRander uses browser text layout information and renders text segments as complete strings instead of drawing individual characters separately.

This allows Persian and Arabic text to preserve their natural shaping and joining behavior.

## Installation

No package manager or external dependency is required.

Download `domrander.js` and include it in your HTML:

```html
<script src="domrander.js"></script>
```

## Basic Usage

```html
<div id="content">
    Hello World
</div>

<script src="domrander.js"></script>

<script>
    const element = document.getElementById("content");

    DOMRander.toCanvas(element).then(canvas => {
        document.body.appendChild(canvas);
    });
</script>
```

## Persian and RTL

DOMRander supports Persian and Arabic text while preserving browser-based text shaping.

```html
<div id="content" dir="rtl">
    سلام دنیا
</div>

<script>
    const element = document.getElementById("content");

    DOMRander.toCanvas(element, {
        scale: 2
    }).then(canvas => {
        document.body.appendChild(canvas);
    });
</script>
```

## Mixed RTL and LTR

Mixed-direction content can also be rendered:

```html
<div id="content" dir="rtl">
    فارسی + English + 123
</div>
```

## Unicode and Persian Testing

DOMRander can be tested with content such as:

```text
سلام دنیا 👋
برنامه‌نویسی فارسی
فارسی + English + 123
RTL ← → LTR
فؤاد
★ ☆ ♥ ♠ ♣
```

These examples are useful for testing:

* Persian text shaping
* Arabic joining
* RTL direction
* LTR direction
* Mixed-direction text
* Numbers
* Unicode symbols
* Emoji
* Special characters

## Screenshots

<p align="center">
  <img src="https://github.com/user-attachments/assets/e4449cd2-0510-455a-bb33-5e6a61239445" width="24%" style="border-radius: 12px;" />
  <img src="https://github.com/user-attachments/assets/a810b43e-9930-40d4-b7df-09b7f47f4dbc" width="24%" style="border-radius: 12px;" />
</p>

Screenshots from the App UI and Export Output

## Images

`<img>` elements are rendered with their decoded bitmap, clipped to the
element's `border-radius` and honouring `object-fit` / `object-position`.

```html
<img
    src="photo.jpg"
    style="
        width: 320px;
        height: 200px;
        object-fit: cover;
        object-position: right top;
        border-radius: 18px;
        opacity: .8;
        transform: rotate(-4deg);
    ">
```

Supported `object-fit` values:

| Value | Behaviour |
| --- | --- |
| `fill` | Stretch to the content box (default) |
| `contain` | Fit inside, letterbox the rest |
| `cover` | Fill the box, crop the overflow |
| `none` | Natural size, centred and clipped |
| `scale-down` | `none` or `contain`, whichever is smaller |

`object-position` accepts keywords (`left`, `center`, `right`, `top`,
`bottom`), percentages and pixel offsets.

Element `opacity` and `transform` are applied to the image as well.

### Image loading

* All images are decoded before drawing starts.
* Images the browser cannot make readable (cross-origin sources without
  CORS headers, missing files, undecodable data) are **skipped**. The rest
  of the tree still renders and the output canvas stays exportable.
* Decoded results are cached by absolute URL and reused across renders,
  so the same image is not downloaded again. The cache entry is dropped
  when no live `<img>` references that URL anymore (the element was
  removed or its `src` changed), so an old bitmap is never drawn.

## Image sample page

`image-sample.html` is a self-contained page you can open directly from
disk (no server required). It exercises:

* a normal raster image
* every `object-fit` value
* `border-radius` clipping, `opacity` and `transform`
* `object-position`
* an unreachable host and a non-decodable image (both skipped)
* an image that can be swapped to test cache invalidation
* Save PNG and a rapid multi-click Render burst

Open `image-sample.html` in a browser and click **Run self-check** to
execute pixel-level assertions.

### How to verify the export

1. Open `image-sample.html` in Chrome, Edge or Firefox.
2. Compare **Browser Preview** (left) with **DOMRander Output** (right).
   * `fill` stretches the 200×100 image to 150×96 (circle becomes an
     ellipse).
   * `contain` leaves white letterboxing above/below.
   * `cover` fills the box and crops the sides.
   * `none` shows the image at its natural size, cropped.
   * The 50% radius cell is a perfect circle; its corners are background.
   * The `.45` opacity cell is visibly washed out.
   * The `rotate(-8deg)` cell is tilted once — not sheared or doubled.
   * The two broken cells are empty, but the yellow “tail” bar below them
     still renders.
3. Click **Render ×5 rapidly**: the status line reports
   `only 1 of 5 published`, and the output panel holds a single canvas
   (the newest one).
4. Click **Save PNG**, open the downloaded file, and confirm it matches
   the right-hand canvas — including the images. If you then edit the
   scene or press **Swap cached image**, Save PNG must export the
   updated result, not the previous canvas.
5. Click **Run self-check** for the automated report (all rows should be
    `✓`).

To confirm image caching, open DevTools → Network, render twice, and
observe that no second image request is issued for an unchanged URL.

## API

### `DOMRander.toCanvas()`

Renders a DOM element to an HTML Canvas element.

```js
const canvas = await DOMRander.toCanvas(element);
```

With options:

```js
const canvas = await DOMRander.toCanvas(element, {
    scale: 2,
    backgroundColor: "#ffffff"
});
```

### `DOMRander.toDataURL()`

Returns the rendered result as a Data URL.

```js
const dataURL = await DOMRander.toDataURL(element);
```

Example:

```js
const link = document.createElement("a");

link.href = await DOMRander.toDataURL(element);
link.download = "render.png";
link.click();
```

### `DOMRander.toBlob()`

Returns the rendered result as a `Blob`.

```js
const blob = await DOMRander.toBlob(element);
```

Example:

```js
const blob = await DOMRander.toBlob(element);

const url = URL.createObjectURL(blob);

const link = document.createElement("a");
link.href = url;
link.download = "render.png";
link.click();

URL.revokeObjectURL(url);
```

## Options

The renderer currently supports the following options:

```js
{
    scale: 1,
    backgroundColor: null
}
```

### `scale`

Controls the output resolution.

```js
const canvas = await DOMRander.toCanvas(element, {
    scale: 2
});
```

A higher scale produces a higher-resolution canvas.

### `backgroundColor`

Defines an optional canvas background color.

```js
const canvas = await DOMRander.toCanvas(element, {
    backgroundColor: "#ffffff"
});
```

Use `null` to keep the background transparent when possible.

## Saving as PNG

The playground can export the DOMRander Canvas result as a PNG image.

```js
const canvas = await DOMRander.toCanvas(element, {
    scale: 2
});

const link = document.createElement("a");

link.download = "domrander-output.png";
link.href = canvas.toDataURL("image/png");

link.click();
```

The downloaded PNG is the actual rendered output produced by DOMRander.

## Playground

DOMRander includes a browser playground for testing HTML and CSS.

The playground provides:

* HTML input
* CSS input
* Browser preview
* DOMRander Canvas output
* Rendering controls
* PNG export
* Engine download

The playground is separated from the renderer itself.

```text
DOMRander/
├── index.html
├── app.js
├── domrander.js
├── image-sample.html
├── image-sample.js
├── image-sample-check.js
├── LICENSE
└── README.md
```

The core renderer does not contain playground-specific logic.

## Rendering Approach

DOMRander relies on the browser's own DOM and text layout engine to obtain rendering information.

For text rendering, it uses browser layout information instead of treating every character as an independent drawing operation.

This is particularly important for scripts such as Persian and Arabic where characters can change their shape depending on their position and surrounding characters.

The renderer also uses browser font information and waits for document fonts before starting the rendering process.

For images, it waits for the live `<img>` elements to load and decode, then records the decoded bitmap for each absolute URL. Element `opacity` and `transform` are applied to the image at draw time, and the bitmap is clipped to the element's rounded border box.

## Current Scope

DOMRander version 1.0.0 focuses on the following rendering capabilities:

* HTML elements
* CSS styling
* Persian
* Arabic
* RTL
* LTR
* Mixed text directions
* Unicode
* Fonts
* Backgrounds
* Gradients
* Borders
* Border radius
* Box shadows
* Opacity
* Transforms
* Basic clipping
* Images
* `object-fit` / `object-position`
* Image caching
* Canvas output
* PNG export
* Data URL output
* Blob output

## Roadmap

Possible future improvements include:

* Pseudo-elements
* `::before` and `::after`
* Input rendering
* Textarea rendering
* Font Awesome support
* More advanced clipping
* More accurate CSS support
* More complex Unicode and bidi handling
* Additional browser compatibility improvements

## Browser Support

DOMRander is designed for modern browsers that support:

* HTML Canvas
* DOM APIs
* `Range`
* `getBoundingClientRect()`
* CSS computed styles
* `document.fonts`
* Modern JavaScript

> [!NOTE]
> **Contributing**
>
> DOMRander is currently distributed under a custom proprietary license.
>
> The source code may be viewed and executed according to the terms defined in the `LICENSE` file.
>
> Contributions, modifications, redistribution, and derivative works require prior written permission from the copyright owner.

## Author

[**Fouad Salehi**](https://github.com/fouad-salehi)

## License

DOMRander is **proprietary software**, not open source. You may view and run the project for personal or evaluation purposes only. Copying, modifying, or redistributing any part of the project is not permitted without prior written permission.

See the [LICENSE](./LICENSE) file for the complete terms.

## Copyright

Copyright © 2026 Fouad Salehi. All rights reserved.
