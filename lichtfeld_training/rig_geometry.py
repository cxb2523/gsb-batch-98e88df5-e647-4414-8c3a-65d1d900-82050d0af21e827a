# SPDX-FileCopyrightText: 2026 LichtFeld Studio Authors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Pure deterministic camera distributions and arc-length path sampling."""
import bisect
import math
import random


def seeded_offset(index, seed, amplitude, phase=0.0, stream=0):
    """Static, index-stable displacement within a ball of the given radius."""
    if not math.isfinite(amplitude) or amplitude < 0:
        raise ValueError('Variation must be finite and nonnegative')
    if amplitude == 0:
        return (0.0, 0.0, 0.0)
    rng = random.Random((stream << 96) + (seed << 32) + index)
    radius = amplitude * rng.random() ** (1/3)
    z = 2*rng.random()-1
    angle = 2*math.pi*rng.random() + phase
    planar = math.sqrt(max(0, 1-z*z))
    return (radius*planar*math.cos(angle), radius*planar*math.sin(angle), radius*z)


def guide_path(shape, radius, start, sweep, turns, minimum, maximum, height):
    """Regular editable paths; spherical bands advance uniformly in sin(elevation)."""
    if shape not in {'ORBIT', 'HELIX', 'SPIRAL'}:
        raise ValueError('Unknown path guide shape')
    if not all(math.isfinite(v) for v in (radius, start, sweep, turns, minimum, maximum, height)) or radius <= 0:
        raise ValueError('Guide dimensions must be finite and radius positive')
    # Blender stores RNA angles as float32, including the 360/90 degree bounds.
    if math.isclose(sweep, 2 * math.pi, rel_tol=0, abs_tol=1e-6):
        sweep = 2 * math.pi
    if not 0 < sweep <= 2 * math.pi or turns <= 0:
        raise ValueError('Use a positive sweep and number of turns')
    if math.isclose(minimum, -math.pi/2, rel_tol=0, abs_tol=1e-6):
        minimum = -math.pi/2
    if math.isclose(maximum, math.pi/2, rel_tol=0, abs_tol=1e-6):
        maximum = math.pi/2
    if shape == 'SPIRAL' and not -math.pi / 2 <= minimum < maximum <= math.pi / 2:
        raise ValueError('Minimum elevation must be below maximum elevation')
    if shape == 'HELIX' and abs(height) < 1e-8:
        raise ValueError('A helix needs a nonzero rise; use Orbit / arc for a flat path')
    closed = shape == 'ORBIT' and math.isclose(sweep, 2 * math.pi, abs_tol=1e-6)
    angle_range = sweep if shape == 'ORBIT' else 2 * math.pi * turns
    segments = max(4, math.ceil(angle_range / math.radians(5)))
    if shape == 'SPIRAL':
        # Bound the elevation step even close to the poles, where linear z
        # produces a much larger angular step than at the equator.
        segments = max(segments, math.ceil((math.sin(maximum)-math.sin(minimum)) /
                                         (1-math.cos(math.radians(5)))))
    points = []
    for index in range(segments + (not closed)):
        t = index / segments
        angle = start + angle_range * t
        z = (math.sin(minimum) + (math.sin(maximum) - math.sin(minimum)) * t
             if shape == 'SPIRAL' else 0)
        r = radius * math.sqrt(max(0, 1 - z*z)) if shape == 'SPIRAL' else radius
        points.append((r * math.cos(angle), r * math.sin(angle),
                       radius*z if shape == 'SPIRAL' else height*t if shape == 'HELIX' else 0))
    return points, closed


def _angular_sweep(sweep):
    # Blender stores RNA angles as float32, including a full turn.
    if math.isclose(sweep, math.tau, rel_tol=0, abs_tol=1e-6):
        return math.tau
    if not 0 < sweep <= math.tau:
        raise ValueError('Use an angular sweep greater than zero and no larger than 360 degrees')
    return sweep


def panorama_views_for_step(sweep, maximum_step):
    """Suggest views per horizontal row, including both ends of a partial sweep."""
    sweep = _angular_sweep(sweep)
    if not math.isfinite(maximum_step) or maximum_step <= 0:
        raise ValueError('Use a positive azimuth step')
    ratio = sweep / maximum_step
    nearest = round(ratio)
    # The two RNA angles are rounded independently to float32. Absorb their
    # combined rounding error at exact divisors before taking the ceiling.
    intervals = nearest if math.isclose(ratio, nearest, rel_tol=2**-23) else math.ceil(ratio)
    return max(4, intervals + (sweep != math.tau))


def directions(count, mode, minimum=0.0, maximum=90.0, rings=3, phase=0.0, *, sweep=2*math.pi, centered=False, aligned=False):
    if count < 4:
        raise ValueError("Use at least four cameras")
    if not math.isfinite(phase):
        raise ValueError('Distribution angles must be finite')
    sweep = _angular_sweep(sweep)
    if centered and sweep != 2*math.pi:
        phase -= sweep/2
    if mode == "SPHERE":
        minimum, maximum = -90.0, 90.0
    if mode in {"SPHERE", "HEMISPHERE"}:
        if not -90 <= minimum < maximum <= 90:
            raise ValueError("Minimum elevation must be below maximum elevation")
        low, high = math.sin(math.radians(minimum)), math.sin(math.radians(maximum))
        for index in range(count):
            z = low + (high - low) * (index + 0.5) / count
            angle = phase + index * math.pi * (3 - math.sqrt(5))
            if sweep != 2*math.pi:
                angle = phase + sweep * ((index * (3-math.sqrt(5))/2) % 1)
            radius = math.sqrt(max(0, 1 - z*z))
            yield (radius * math.cos(angle), radius * math.sin(angle), z)
    elif mode == "RINGS":
        if not -89.9 <= minimum <= maximum <= 89.9:
            raise ValueError("Elevation rows must stay between -89.9 and 89.9 degrees")
        if rings > 1 and minimum == maximum:
            raise ValueError("Multiple elevation rows require different elevations")
        if not 1 <= rings <= count // 4:
            raise ValueError("Each elevation row needs at least four cameras")
        for ring in range(rings):
            size = count // rings + (ring < count % rings)
            elevation = math.radians((minimum + maximum)/2 if rings == 1 else
                                     minimum + (maximum-minimum)*ring/(rings-1))
            for index in range(size):
                angle = (phase + 2*math.pi*(index + (0 if aligned else (ring % 2)*0.5))/size if sweep == 2*math.pi else
                         phase + sweep*index/(size-1))
                yield (math.cos(elevation)*math.cos(angle),
                       math.cos(elevation)*math.sin(angle), math.sin(elevation))
    else:
        raise ValueError("Unknown camera distribution")


def distance_layer_counts(count, layers, inner_percent=100):
    """Allocate the camera budget from the outer layer inward."""
    if layers < 1 or count // layers < 4:
        raise ValueError('Use at least four cameras per layer')
    if layers == 1 or inner_percent == 100:
        size, extra = divmod(count, layers)
        return tuple(size + (layer < extra) for layer in range(layers))

    weights = [(inner_percent / 100) ** (layer / (layers - 1)) for layer in range(layers)]
    available = count - 4 * layers
    total_weight = sum(weights)
    shares = [available * weight / total_weight for weight in weights]
    whole = [int(share) for share in shares]
    remainder_order = sorted(range(layers), key=lambda layer: whole[layer] - shares[layer])
    for layer in remainder_order[:available - sum(whole)]:
        whole[layer] += 1
    return tuple(size + 4 for size in whole)


def distance_layer_ratios(layers, nearest_percent, custom=''):
    """Return radii as fractions of the outer radius, ordered outside in."""
    if not custom:
        return (1.0,) if layers == 1 else tuple(
            (nearest_percent / 100) ** (layer / (layers - 1)) for layer in range(layers))
    try:
        ratios = (1.0, *(float(value.replace(",", ".")) / 100 for value in custom.split()))
    except ValueError:
        ratios = ()
    if len(ratios) != layers or not all(0.01 <= inner < outer for outer, inner in zip(ratios, ratios[1:])):
        raise ValueError(f'Enter {layers - 1} inner percentages in descending order, from 1 to below 100')
    return ratios


def radial_samples(recipe, radius):
    """Yield direction, nominal distance and seeded displacement in camera order."""
    count = recipe['views']
    mode = recipe['rig_mode']
    layers = recipe.get('rig_distance_layers', 1)
    nearest = recipe.get('rig_nearest_percent', 75) / 100
    counts = distance_layer_counts(count, layers, recipe.get('rig_inner_weight', 100))
    if layers > 1 and (mode not in {'SPHERE', 'HEMISPHERE'} or not 0 < nearest < 1):
        raise ValueError('Distance layers need a sphere or cap and a nearer inner layer')
    ratios = distance_layer_ratios(layers, nearest * 100, recipe.get('rig_layer_spacing', ''))
    phase = recipe.get('rig_phase', 0)
    seed = recipe.get('rig_variation_seed', 0)
    variation = recipe.get('rig_position_variation', 0)
    index = 0
    for layer, size in enumerate(counts):
        distance = radius * ratios[layer]
        layer_phase = phase + layer * math.pi * (3 - math.sqrt(5))
        for direction in directions(size, mode, recipe.get('rig_min', 0), recipe.get('rig_max', 85),
                                    recipe.get('rig_rings', 1), layer_phase):
            yield direction, distance, seeded_offset(index, seed, distance * variation / 100, phase)
            index += 1


def station_view_count(views, shape, rows):
    return views * rows if shape == 'GRID' else views


def station_directions(count, shape, phase, sweep, minimum, maximum, *, centered=False, rows=2):
    """Adapt the shared distributions to station axes: forward X, left Y, up Z."""
    if shape == 'BAND':
        yield from directions(count, 'RINGS', 0, 0, 1, phase, sweep=sweep, centered=centered)
    elif shape == 'GRID':
        yield from directions(station_view_count(count, shape, rows), 'RINGS', minimum, maximum,
                              rows, phase, sweep=sweep, centered=centered, aligned=True)
    elif shape == 'ELEVATION':
        yield from directions(count, 'HEMISPHERE', minimum, maximum, phase=phase,
                              sweep=sweep, centered=centered)
    elif shape == 'SPHERE':
        yield from directions(count, 'SPHERE', phase=phase)
    elif shape == 'HEMISPHERE':
        for x, y, z in directions(count, 'HEMISPHERE'):
            yield (z*math.cos(phase)-x*math.sin(phase),
                   z*math.sin(phase)+x*math.cos(phase), y)
    else:
        raise ValueError('Unknown station coverage')


def sample_path(points, count, cyclic=False, *, spacing=None):
    if spacing is None and count < 2:
        raise ValueError("The path needs at least two samples")
    if any(not math.isfinite(value) for point in points for value in point):
        raise ValueError("Path coordinates must be finite")
    if len(points) < 2:
        raise ValueError("The path needs at least two distinct points")
    points = list(points)
    if cyclic and points[-1] != points[0]:
        points.append(points[0])
    distance = [0.0]
    for a, b in zip(points, points[1:]):
        distance.append(distance[-1] + math.dist(a, b))
    if distance[-1] < 1e-8:
        raise ValueError("The path has zero length")
    if spacing is not None:
        if not math.isfinite(spacing) or spacing <= 0:
            raise ValueError("Camera spacing must be positive and finite")
        intervals = distance[-1] / spacing
        if not math.isfinite(intervals):
            raise ValueError('Spacing would exceed 1,000 cameras; increase the spacing')
        count = math.ceil(intervals) + (not cyclic)
        if not 4 <= count <= 1000:
            raise ValueError(f"Spacing would create {count:,} cameras; adjust it to create 4–1,000 cameras")
    for index in range(count):
        position = distance[-1] * index / (count if cyclic else count - 1)
        segment = min(len(points)-2, max(0, bisect.bisect_right(distance, position)-1))
        length = distance[segment+1]-distance[segment]
        fraction = (position-distance[segment])/length if length else 0
        a, b = points[segment:segment+2]
        yield tuple(x + fraction*(y-x) for x, y in zip(a, b))


def pose_key(frame):
    return tuple(value for row in frame[:3] for value in row)


def repeated_poses(frames):
    """Find exact evaluated pose repetitions, yielding between cameras."""
    seen={};matches=[]
    for index,frame in enumerate(frames):
        key=pose_key(frame)
        if key in seen:matches.append((seen[key],index))
        else:seen[key]=index
        yield
    return matches
