import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import EventEmitter from '../Utils/EventEmitter.js'
import { applyPalette, disposeObject3D } from '../Utils/materials.js'

// Gift-box-specific look, applied through the shared palette pipeline
const BOX_PALETTE_CONFIG = {
    palette: ['#ffaec9', '#ffd3ba', '#baffd8', '#b4e7ff', '#dfc4ff'],
    lerp: 0.75,
    metalness: { base: 0.1, add: 0.1, cap: 0.24 },
    roughness: { base: 0.6, add: 0.04, min: 0.42, max: 0.74 },
    emissiveScale: 0.07,
    emissiveIntensity: 0.18,
    flatShading: true
}

export default class Box extends EventEmitter {
    constructor({ world }) {
        super()

        this.world = world
        this.experience = world.experience
        this.scene = this.experience.scene
        this.ui = window.tamagotchiUI

        this.loader = new GLTFLoader()
        this.hatchDelay = 8000
        this.loading = false
        this.state = {
            isHatching: false,
            hasHatched: false
        }

        this.handleAnimationFinished = this.onAnimationFinished.bind(this)

        this.loadModel()
        this.hatchSound = new Audio('sounds/pop.wav')
    }

    loadModel() {
        if (this.loading || this.model) {
            return
        }

        this.loading = true
        this.loader.load(
            'models/GiftBox/gift_loot_box_thing_wip.glb',
            (gltf) => {
                this.loading = false
                if (this.model) return

                this.model = gltf.scene
                this.model.scale.set(0.52, 0.52, 0.52)
                this.model.position.set(0, 0, 0)
                applyPalette(this.model, BOX_PALETTE_CONFIG)
                this.model.traverse((child) => {
                    if (!child.isMesh) return
                    child.castShadow = true
                    child.receiveShadow = true
                })
                this.scene.add(this.model)

                gltf.animations.forEach((clip) => {
                    if (clip.name === 'Take 001') {
                        clip.name = 'Hatch'
                    }
                })

                this.animations = gltf.animations
                this.mixer = new THREE.AnimationMixer(this.model)

                if (this.experience.gui && !this.debugFolder) {
                    this.debugFolder = this.experience.gui.addFolder('Gift Box')
                    this.hatchButton = this.debugFolder
                        .add({ hatch: () => this.triggerAnimation() }, 'hatch')
                        .name('Hatch')
                }
            },
            undefined,
            (error) => {
                this.loading = false
                console.error('Failed to load gift box model', error)
            }
        )
    }

    canTrigger() {
        return Boolean(this.model && this.animations && this.mixer) && !this.state.isHatching && !this.state.hasHatched
    }

    triggerAnimation() {
        if (!this.canTrigger()) {
            return false
        }

        this.state.isHatching = true
        this.ui?.showHatchingOverlay?.(true)
        this.ui?.setStatusMessage?.('Egg wobbling… almost ready!')
        this.ui?.logEvent?.('Incubation sequence started')
        this.trigger('boxHatching')

        if (this.hatchButton && this.hatchButton.disable) {
            this.hatchButton.disable()
        }

        if (this.hatchTimer) {
            clearTimeout(this.hatchTimer)
        }

        this.hatchTimer = window.setTimeout(() => {
            const started = this.playAnimation('Hatch')
            if (!started) {
                this.state.isHatching = false
                this.ui?.showHatchingOverlay?.(false)
            }
        }, this.hatchDelay)

        return true
    }

    playAnimation(name) {
        if (!this.animations || !this.mixer) {
            return false
        }

        const clip = THREE.AnimationClip.findByName(this.animations, name)
        if (!clip) {
            console.warn(`Animation ${name} not found`)
            return false
        }

        this.mixer.stopAllAction()
        const action = this.mixer.clipAction(clip)
        action.reset()
        action.loop = THREE.LoopOnce
        action.clampWhenFinished = true
        action.play()

        if (this.hatchSoundTimer) {
            clearTimeout(this.hatchSoundTimer)
        }
        this.hatchSoundTimer = window.setTimeout(() => {
            this.playHatchSound()
        }, 420)

        this.mixer.removeEventListener('finished', this.handleAnimationFinished)
        this.mixer.addEventListener('finished', this.handleAnimationFinished)
        return true
    }

    playHatchSound() {
        if (!this.hatchSound) return
        this.hatchSound.currentTime = 0
        this.hatchSound.play().catch(() => {})
    }

    onAnimationFinished() {
        // Guard against stale/duplicate 'finished' events: only a hatch that is
        // actually in flight may complete, and only once. After reset() a late
        // event from the old mixer must not spawn a robot or re-dispose the box.
        if (!this.state.isHatching || this.state.hasHatched) {
            return
        }

        if (this.mixer) {
            this.mixer.removeEventListener('finished', this.handleAnimationFinished)
        }
        this.state.isHatching = false
        this.state.hasHatched = true

        if (this.hatchTimer) {
            clearTimeout(this.hatchTimer)
            this.hatchTimer = null
        }

        if (this.hatchSoundTimer) {
            clearTimeout(this.hatchSoundTimer)
            this.hatchSoundTimer = null
        }

        this.disposeModel()

        if (this.hatchButton && typeof this.hatchButton.destroy === 'function') {
            this.hatchButton.destroy()
            this.hatchButton = null
        }

        if (this.debugFolder && typeof this.debugFolder.destroy === 'function') {
            this.debugFolder.destroy()
            this.debugFolder = null
        }

        this.ui?.showHatchingOverlay?.(false)
        this.ui?.setStatusMessage?.('Your buddy just hatched! Give them something to do')

        this.trigger('boxHatched')
    }

    /**
     * Cancels any in-flight hatch (pending timer, running animation, sound)
     * and restores a fresh egg so deploy can be triggered again. Safe to call
     * at any point: before hatching, mid-animation, or after hatching.
     */
    reset() {
        if (this.hatchTimer) {
            clearTimeout(this.hatchTimer)
            this.hatchTimer = null
        }

        if (this.hatchSoundTimer) {
            clearTimeout(this.hatchSoundTimer)
            this.hatchSoundTimer = null
        }

        if (this.mixer) {
            this.mixer.removeEventListener('finished', this.handleAnimationFinished)
            this.mixer.stopAllAction()
            this.mixer = null
        }

        this.animations = null
        this.state.isHatching = false
        this.state.hasHatched = false

        // Releases the egg's cloned tint materials (and geometry) exactly once
        this.disposeModel()

        if (this.hatchButton && typeof this.hatchButton.destroy === 'function') {
            this.hatchButton.destroy()
            this.hatchButton = null
        }

        if (this.debugFolder && typeof this.debugFolder.destroy === 'function') {
            this.debugFolder.destroy()
            this.debugFolder = null
        }

        this.ui?.showHatchingOverlay?.(false)

        // Bring back a fresh egg so the next deploy starts from a clean state
        this.loadModel()
    }

    disposeModel() {
        if (!this.model) return
        this.scene.remove(this.model)
        disposeObject3D(this.model)
        this.model = null
    }

    update(deltaTime) {
        if (this.mixer) {
            this.mixer.update(deltaTime)
        }
    }
}