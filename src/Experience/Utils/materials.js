import * as THREE from 'three'

/**
 * Shared palette tinting pipeline.
 *
 * Walks `object3d` in traversal (depth-first) order and assigns palette colors
 * cyclically — mesh N gets `palette[N % palette.length]`. Every material is
 * CLONED before being tinted, so the GLB's original materials are never
 * mutated and repeated hatches/resets always start from pristine sources.
 *
 * Per-model differences (palette, lerp strength, metalness/roughness shaping,
 * emissive) are passed in via `config`, so the gift box and the robot share
 * this one code path while keeping their own look.
 *
 * @param {THREE.Object3D} object3d
 * @param {object} config
 * @param {string[]} config.palette        Colors cycled in traversal order
 * @param {number}   [config.lerp]         How far each material color is lerped toward its swatch
 * @param {object}   [config.metalness]    { base, add, cap } -> min(cap, (value ?? base) + add)
 * @param {object}   [config.roughness]    { base, add, min, max } -> clamp((value ?? base) + add, min, max)
 * @param {number}   [config.emissiveScale]
 * @param {number}   [config.emissiveIntensity]
 * @param {boolean}  [config.flatShading]
 */
export function applyPalette(object3d, config = {}) {
    const {
        palette,
        lerp = 0.75,
        metalness = {},
        roughness = {},
        emissiveScale = 0.07,
        emissiveIntensity = 0.18,
        flatShading = true
    } = config

    if (!object3d || !Array.isArray(palette) || palette.length === 0) return

    const metalBase = metalness.base ?? 0.1
    const metalAdd = metalness.add ?? 0.1
    const metalCap = metalness.cap ?? 0.24
    const roughBase = roughness.base ?? 0.6
    const roughAdd = roughness.add ?? 0.04
    const roughMin = roughness.min ?? 0.42
    const roughMax = roughness.max ?? 0.74

    let index = 0
    object3d.traverse((child) => {
        if (!child.isMesh || !child.material) return

        const tintMaterial = (material) => {
            if (!material) return material

            // Never mutate the GLB source material — always work on a clone
            const cloned = material.clone()
            const swatch = new THREE.Color(palette[index % palette.length])

            if (cloned.color) {
                cloned.color.lerp(swatch, lerp)
            } else {
                cloned.color = swatch.clone()
            }

            cloned.metalness = Math.min(metalCap, (cloned.metalness ?? metalBase) + metalAdd)
            cloned.roughness = THREE.MathUtils.clamp((cloned.roughness ?? roughBase) + roughAdd, roughMin, roughMax)
            cloned.emissive = swatch.clone().multiplyScalar(emissiveScale)
            cloned.emissiveIntensity = emissiveIntensity
            cloned.flatShading = flatShading

            index += 1
            return cloned
        }

        if (Array.isArray(child.material)) {
            child.material = child.material.map((material) => tintMaterial(material))
        } else {
            child.material = tintMaterial(child.material)
        }
    })
}

/**
 * Disposes every mesh geometry and/or material under `root`.
 * Used by the gift box, the robot and stale async loads so all of them
 * release GPU resources through the same code path.
 */
export function disposeObject3D(root, { disposeGeometry = true, disposeMaterial = true } = {}) {
    if (!root) return

    root.traverse((child) => {
        if (!child.isMesh) return

        if (disposeGeometry && child.geometry && typeof child.geometry.dispose === 'function') {
            child.geometry.dispose()
        }

        if (disposeMaterial && child.material) {
            const materials = Array.isArray(child.material) ? child.material : [child.material]
            materials.forEach((material) => {
                if (material && typeof material.dispose === 'function') {
                    material.dispose()
                }
            })
        }
    })
}
