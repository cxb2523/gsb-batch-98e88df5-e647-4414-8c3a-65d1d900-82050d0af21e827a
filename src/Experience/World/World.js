import Lights from './Lights.js'
import Floor from './Floor.js'
import Box from './Box.js'
import Robot from './Robot.js'

export default class World {
    constructor({ experience }) {
        this.experience = experience
        this.scene = experience.scene
        this.ui = window.tamagotchiUI

        // Allow experience consumers to grab the world reference later on
        this.experience.world = this

        this.setup()
        this.registerEvents()
    }

    setup() {
        this.lights = new Lights({ experience: this.experience })
        this.floor = new Floor({ experience: this.experience })
        this.box = new Box({ world: this })
        this.robot = new Robot({ world: this })
    }

    registerEvents() {
        if (!this.box) return

        this.box.on('boxHatched', () => {
            this.robot.loadModel()
        })
    }

    /**
     * Resets whatever phase the experience is currently in.
     *
     * - Robot alive/dead  -> pet-level reset (battery, waste, animations)
     * - Egg hatching or robot still loading -> cancels the in-flight hatch,
     *   disposes the robot (invalidating its pending load) and restores a
     *   fresh egg, so no duplicate robots or leaked box materials can appear.
     *
     * Returns 'pet' or 'incubation' so the UI can react accordingly.
     */
    reset() {
        if (this.robot?.hasSpawned() && this.robot.tamagotchiController) {
            this.robot.tamagotchiController.reset()
            return 'pet'
        }

        this.robot?.dispose()
        this.box?.reset()
        return 'incubation'
    }

    update(deltaTime) {
        this.box?.update(deltaTime)
        this.robot?.update(deltaTime)
    }
}