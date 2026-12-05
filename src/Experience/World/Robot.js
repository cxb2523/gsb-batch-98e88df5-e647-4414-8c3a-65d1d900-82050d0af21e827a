import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import TamagotchiController from './TamagotchiController.js'
import { applyPalette, disposeObject3D } from '../Utils/materials.js'

// Robot-specific look, applied through the shared palette pipeline
const ROBOT_PALETTE_CONFIG = {
    palette: ['#ffb3ba', '#bae1ff', '#ffffba', '#baffc9', '#ffd9ba', '#e0bbff'],
    lerp: 0.75,
    metalness: { base: 0.08, add: 0.08, cap: 0.25 },
    roughness: { base: 0.62, add: 0, min: 0.5, max: 0.72 },
    emissiveScale: 0.1,
    emissiveIntensity: 0.2,
    flatShading: true
}

export default class Robot {
    constructor({ world }) {
        this.world = world
        this.experience = world.experience
        this.scene = this.experience.scene
        this.loader = new GLTFLoader()

        this.tamagotchiController = null
        this.loading = false
        // Incremented on every load/dispose so a stale async GLTF callback
        // (e.g. reset while the robot is still loading) can be detected
        this.loadToken = 0
    }

    hasSpawned() {
        return Boolean(this.model)
    }

    loadModel() {
        if (this.loading || this.model) {
            return
        }

        this.loading = true
        const token = ++this.loadToken
        this.loader.load(
            'models/RobotExpressive/RobotExpressive.glb',
            (gltf) => {
                this.loading = false

                // Stale load (reset/dispose happened while loading) or a
                // duplicate — free the freshly parsed resources immediately
                // instead of adding a second robot to the scene
                if (token !== this.loadToken || this.model) {
                    disposeObject3D(gltf.scene)
                    return
                }

                this.model = gltf.scene
                this.model.animations = gltf.animations
                this.model.scale.set(1.05, 1.05, 1.05)
                this.model.position.set(0, -0.05, 0)

                applyPalette(this.model, ROBOT_PALETTE_CONFIG)
                this.model.traverse((child) => {
                    if (!child.isMesh) return
                    child.castShadow = true
                    child.receiveShadow = true
                })

                this.scene.add(this.model)

                this.tamagotchiController = new TamagotchiController({ robot: this, experience: this.experience })
                window.tamagotchiUI?.setStatusMessage?.("Hi! I'm awake and ready to play.")
                window.tamagotchiUI?.logEvent?.('Your robot friend just said hello')
            },
            undefined,
            (error) => {
                this.loading = false
                console.error('Failed to load robot model', error)
            }
        )
    }

    /**
     * Removes the robot (if spawned) and releases everything it owns:
     * the pet controller (which disposes the shared waste geometry exactly
     * once), the cloned tint materials and the model geometry. Any robot
     * GLB still loading is invalidated so it can never appear later.
     */
    dispose() {
        this.loadToken += 1
        this.loading = false

        if (this.tamagotchiController) {
            this.tamagotchiController.destroy()
            this.tamagotchiController = null
        }

        if (this.model) {
            this.scene.remove(this.model)
            disposeObject3D(this.model)
            this.model = null
        }
    }

    update(deltaTime) {
        this.tamagotchiController?.update(deltaTime)
    }
}
