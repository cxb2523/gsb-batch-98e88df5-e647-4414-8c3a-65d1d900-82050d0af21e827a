/**
 * Local, reproducible verification for:
 *  1. the shared palette pipeline (traversal-order color assignment, material
 *     cloning, per-model configs),
 *  2. waste recycling (per-waste materials released on clean/reset/death,
 *     shared geometry released exactly once on controller destroy, waste
 *     still visible after reset),
 *  3. the hatch race (no duplicate robots, no leaked box materials when
 *     reset/re-deploy happens before the box animation finishes).
 *
 * Run from the repo root:  node scripts/verify.mjs
 */

globalThis.window = globalThis // Box/TamagotchiController reference window.*

const THREE = await import('three')
const { applyPalette, disposeObject3D } = await import('../src/Experience/Utils/materials.js')
const { default: TamagotchiController } = await import('../src/Experience/World/TamagotchiController.js')
const { default: Robot } = await import('../src/Experience/World/Robot.js')
const { default: Box } = await import('../src/Experience/World/Box.js')

let passed = 0
let failed = 0

function check(condition, label) {
    if (condition) {
        passed += 1
        console.log(`  ✓ ${label}`)
    } else {
        failed += 1
        console.error(`  ✗ ${label}`)
    }
}

function spyDispose(resource) {
    const spy = { count: 0 }
    const original = resource.dispose.bind(resource)
    resource.dispose = () => { spy.count += 1; original() }
    return spy
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const BOX_CONFIG = {
    palette: ['#ffaec9', '#ffd3ba', '#baffd8', '#b4e7ff', '#dfc4ff'],
    lerp: 0.75,
    metalness: { base: 0.1, add: 0.1, cap: 0.24 },
    roughness: { base: 0.6, add: 0.04, min: 0.42, max: 0.74 },
    emissiveScale: 0.07,
    emissiveIntensity: 0.18,
    flatShading: true
}

const ROBOT_CONFIG = {
    palette: ['#ffb3ba', '#bae1ff', '#ffffba', '#baffc9', '#ffd9ba', '#e0bbff'],
    lerp: 0.75,
    metalness: { base: 0.08, add: 0.08, cap: 0.25 },
    roughness: { base: 0.62, add: 0, min: 0.5, max: 0.72 },
    emissiveScale: 0.1,
    emissiveIntensity: 0.2,
    flatShading: true
}

// ---------------------------------------------------------------------------
console.log('\n[1] Shared palette pipeline')

function buildPaletteRig() {
    // Depth-first traversal order: mesh0, mesh1, mesh2(matA,matB), mesh3, mesh4, mesh5
    const original = new THREE.MeshStandardMaterial({ color: '#808080' })
    const meshes = []
    const mk = (name, material) => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material)
        mesh.name = name
        meshes.push(mesh)
        return mesh
    }
    const root = new THREE.Group()
    const group = new THREE.Group()
    root.add(mk('mesh0', original))
    root.add(group)
    group.add(mk('mesh1', original))
    group.add(mk('mesh2', [original, original])) // multi-material mesh
    root.add(mk('mesh3', original))
    root.add(mk('mesh4', original))
    root.add(mk('mesh5', original))
    return { root, original, meshes }
}

{
    const { root, original, meshes } = buildPaletteRig()
    const originalHex = original.color.getHexString()

    applyPalette(root, BOX_CONFIG)

    check(original.color.getHexString() === originalHex, 'GLB source material color untouched (materials are cloned)')
    check(original.flatShading === false, 'GLB source material flatShading untouched')
    check(meshes[0].material !== original, 'mesh materials are clones, not the source')

    // Expected assignment: palette index cycles in traversal order.
    // mesh2 has a 2-material array, so it consumes two palette slots.
    const assignments = [
        ['mesh0', 0], ['mesh1', 1], ['mesh2[0]', 2], ['mesh2[1]', 3],
        ['mesh3', 4], ['mesh4', 0], ['mesh5', 1] // wraps around the 5-color palette
    ]
    console.log('  palette assignment order (box config):')
    const flat = [meshes[0], meshes[1], meshes[2], meshes[3], meshes[4], meshes[5]]
    const getMat = (i, sub) => (sub === undefined ? flat[i].material : flat[i].material[sub])
    let orderOk = true
    assignments.forEach(([label, paletteIndex], k) => {
        const mat = k === 2 ? getMat(2, 0) : k === 3 ? getMat(2, 1) : getMat(k > 3 ? k - 1 : k)
        const swatch = new THREE.Color(BOX_CONFIG.palette[paletteIndex])
        const expected = new THREE.Color('#808080').lerp(swatch, BOX_CONFIG.lerp)
        const ok = mat.color.getHexString() === expected.getHexString()
        orderOk = orderOk && ok
        console.log(`    ${label} -> palette[${paletteIndex}] ${BOX_CONFIG.palette[paletteIndex]} (got #${mat.color.getHexString()})`)
    })
    check(orderOk, 'colors cycle through the palette in traversal order (incl. wrap-around and material arrays)')

    const m0 = meshes[0].material
    check(Math.abs(m0.metalness - 0.1) < 1e-6, 'metalness shaped by config (min(cap, base+add))')
    check(Math.abs(m0.roughness - 0.74) < 1e-6, 'roughness clamped into config range')
    check(m0.emissiveIntensity === 0.18 && m0.emissive.getHexString() === new THREE.Color(BOX_CONFIG.palette[0]).multiplyScalar(0.07).getHexString(), 'emissive derived from swatch')
    check(m0.flatShading === true, 'flat shading applied')
}

{
    const { root, meshes } = buildPaletteRig()
    applyPalette(root, ROBOT_CONFIG)
    const m0 = meshes[0].material
    check(Math.abs(m0.metalness - 0.08) < 1e-6, 'robot config keeps its own metalness')
    check(Math.abs(m0.roughness - 0.72) < 1e-6, 'robot config keeps its own roughness clamp (no add)')
    check(m0.emissiveIntensity === 0.2, 'robot config keeps its own emissive intensity')
    check(m0.color.getHexString() === new THREE.Color('#808080').lerp(new THREE.Color(ROBOT_CONFIG.palette[0]), 0.75).getHexString(), 'robot palette applied with same shared function')
}

// ---------------------------------------------------------------------------
console.log('\n[2] Waste recycling (shared geometry, per-waste materials)')

{
    const scene = new THREE.Scene()
    const robotModel = new THREE.Group()
    robotModel.animations = ['Walking', 'Death', 'Jump', 'Dance', 'ThumbsUp']
        .map((name) => new THREE.AnimationClip(name, 0.5, []))
    const experience = { scene, world: { lights: { updateLightIntensity() {} } } }
    const controller = new TamagotchiController({ robot: { model: robotModel, experience }, experience })

    const geometrySpy = spyDispose(controller.wasteGeometry)
    const templateSpy = spyDispose(controller.wasteMaterial)

    // Placement rejects overlapping positions, so retry until 3 are placed
    for (let attempt = 0; attempt < 60 && controller.wasteObjects.length < 3; attempt += 1) {
        controller.createWaste()
    }
    check(controller.wasteObjects.length === 3, '3 waste objects created')
    check(controller.wasteObjects.every((w) => w.geometry === controller.wasteGeometry), 'all waste meshes share ONE geometry')
    const materialSpies = controller.wasteObjects.map((w) => spyDispose(w.material))
    check(new Set(controller.wasteObjects.map((w) => w.material)).size === controller.wasteObjects.length, 'each waste has its own cloned material')
    check(controller.wasteObjects.every((w) => w.parent === scene), 'waste visible in scene')

    controller.cleanWaste()
    check(controller.wasteObjects.length === 0 && !scene.children.some((c) => c.geometry === controller.wasteGeometry), 'clean: waste removed from scene')
    check(materialSpies.every((s) => s.count === 1), 'clean: every waste material disposed exactly once')
    check(geometrySpy.count === 0, 'clean: shared geometry NOT disposed')

    controller.createWaste()
    check(controller.wasteObjects.length === 1 && controller.wasteObjects[0].parent === scene, 'waste created after clean is visible again')
    const resetSpy = spyDispose(controller.wasteObjects[0].material)

    controller.reset()
    check(controller.wasteObjects.length === 0, 'reset: waste removed')
    check(resetSpy.count === 1, 'reset: waste material disposed')
    check(geometrySpy.count === 0, 'reset: shared geometry still NOT disposed')

    controller.createWaste()
    const regrown = controller.wasteObjects[0]
    check(Boolean(regrown) && regrown.parent === scene && regrown.geometry !== null, 'waste created after reset is visible (shared geometry still valid)')
    const deathSpy = spyDispose(regrown.material)

    controller.die()
    check(controller.wasteObjects.length === 0 && regrown.parent === null, 'death: waste removed from scene')
    check(deathSpy.count === 1, 'death: waste material disposed')
    check(geometrySpy.count === 0, 'death: shared geometry still NOT disposed')

    controller.destroy()
    check(geometrySpy.count === 1, 'destroy: shared geometry disposed exactly once')
    check(templateSpy.count === 1, 'destroy: template material disposed exactly once')
    controller.destroy()
    check(geometrySpy.count === 1 && templateSpy.count === 1, 'destroy is idempotent')
    controller.update(0.016)
    controller.createWaste()
    check(controller.wasteObjects.length === 0, 'no waste created after destroy')
}

// ---------------------------------------------------------------------------
console.log('\n[3] Hatch race (reset / repeated deploy before the animation ends)')

function makeBoxRig() {
    const box = Object.create(Box.prototype)
    box.ui = null
    box.hatchDelay = 30
    box.state = { isHatching: false, hasHatched: false }
    box.handleAnimationFinished = Box.prototype.onAnimationFinished.bind(box)
    box.scene = new THREE.Scene()
    box.experience = { gui: null }
    box.hatchSound = null
    box.hatchButton = null
    box.debugFolder = null
    box.hatchTimer = null
    box.hatchSoundTimer = null
    box.loading = false
    box.events = []
    box.trigger = (name) => box.events.push(name)
    box.materialSpies = []
    box.reloads = 0
    const hatchClip = new THREE.AnimationClip('Hatch', 0.05, [])
    const installEgg = () => {
        const material = new THREE.MeshStandardMaterial()
        box.materialSpies.push(spyDispose(material))
        const model = new THREE.Group()
        model.add(new THREE.Mesh(new THREE.BoxGeometry(), material))
        box.model = model
        box.animations = [hatchClip]
        box.mixer = new THREE.AnimationMixer(model)
        box.scene.add(model)
    }
    installEgg()
    box.loadModel = () => { box.reloads += 1; installEgg() }
    return box
}

{
    const box = makeBoxRig()

    check(box.triggerAnimation() === true, 'first deploy starts the hatch')
    check(box.triggerAnimation() === false, 'repeated deploy while hatching is rejected')

    // Reset BEFORE the hatch animation even starts (hatch timer still pending)
    box.reset()
    check(box.materialSpies[0].count === 1, 'reset: first egg materials disposed exactly once')
    check(box.reloads === 1 && box.model !== null, 'reset: a fresh egg was restored')
    check(box.state.isHatching === false && box.state.hasHatched === false, 'reset: hatch state cleared')

    await sleep(60) // longer than hatchDelay — the cancelled timer must not fire
    check(box.events.filter((e) => e === 'boxHatched').length === 0, 'cancelled hatch timer never completes (no robot spawned)')

    // Deploy again on the fresh egg, let the animation start, then reset mid-animation
    check(box.triggerAnimation() === true, 'deploy works again after reset')
    await sleep(50) // hatchDelay elapsed -> playAnimation('Hatch') ran
    box.reset()
    check(box.materialSpies[1].count === 1, 'mid-animation reset: second egg materials disposed exactly once')

    // A stale 'finished' event from the old mixer must not hatch anything
    box.onAnimationFinished()
    check(box.events.filter((e) => e === 'boxHatched').length === 0, 'stale finished event after reset is ignored (no robot, no double dispose)')
    check(box.materialSpies[1].count === 1, 'stale finish did not re-dispose anything')

    // Normal completion: hatches exactly once
    check(box.triggerAnimation() === true, 'deploy works after mid-animation reset')
    await sleep(50)
    box.onAnimationFinished()
    box.onAnimationFinished() // duplicate event
    check(box.events.filter((e) => e === 'boxHatched').length === 1, 'boxHatched fires exactly once')
    check(box.materialSpies[2].count === 1, 'hatched egg materials disposed exactly once')
}

// ---------------------------------------------------------------------------
console.log('\n[4] Robot load race (reset while the robot GLB is still loading)')

{
    const scene = new THREE.Scene()
    const robot = new Robot({ world: { experience: { scene } } })

    const pending = []
    robot.loader = { load: (url, onLoad) => pending.push(onLoad) }

    const makeGltf = () => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial())
        const group = new THREE.Group()
        group.add(mesh)
        return { scene: group, animations: [new THREE.AnimationClip('Walking', 0.5, [])], mesh }
    }

    robot.loadModel()
    robot.dispose() // reset arrives while the GLB is in flight

    const stale = makeGltf()
    const staleSpy = spyDispose(stale.mesh.material)
    pending.shift()(stale) // the in-flight load finally resolves
    check(!robot.model && scene.children.length === 0, 'stale robot load is not added to the scene (no duplicate robots)')
    check(staleSpy.count === 1, 'stale robot GLB resources are released immediately')

    robot.loadModel() // next incubation completes normally
    const fresh = makeGltf()
    pending.shift()(fresh)
    check(robot.model !== null && robot.model.parent === scene, 'robot loads normally after the race')
    check(robot.tamagotchiController !== null, 'pet controller created for the fresh robot')

    robot.dispose()
    check(robot.model === null && robot.tamagotchiController === null && scene.children.length === 0, 'dispose removes the robot and destroys its controller')
}

// ---------------------------------------------------------------------------
console.log(`\n${failed === 0 ? 'ALL CHECKS PASSED' : 'FAILURES PRESENT'} — ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
