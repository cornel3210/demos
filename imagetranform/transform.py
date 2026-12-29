"""Tilt images as flat planes using a perspective transformation."""

import argparse
import math
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageOps


def angle(value: str) -> float:
    try:
        result = float(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("angle must be a number") from exc
    if not math.isfinite(result) or not -20 <= result <= 20:
        raise argparse.ArgumentTypeError("angle must be between -20 and +20 degrees")
    return result


def transform_image(
    image: Image.Image, yaw: float = 0, pitch: float = 0
) -> Image.Image:
    """Return a perspective-tilted RGBA image with transparent padding."""
    for value in (yaw, pitch):
        if not math.isfinite(value) or not -20 <= value <= 20:
            raise ValueError("angles must be between -20 and +20 degrees")

    image = ImageOps.exif_transpose(image).convert("RGBA")
    if yaw == 0 and pitch == 0:
        return image.copy()

    width, height = image.size
    if width < 2 or height < 2:
        raise ValueError("tilting requires an image at least 2 by 2 pixels")

    source = np.float32(
        [[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]]
    )
    center = np.array([(width - 1) / 2, (height - 1) / 2])
    points = np.column_stack((source - center, np.zeros(4)))
    yaw, pitch = np.radians([yaw, pitch])
    rotation_y = np.array(
        [[np.cos(yaw), 0, np.sin(yaw)], [0, 1, 0],
         [-np.sin(yaw), 0, np.cos(yaw)]]
    )
    rotation_x = np.array(
        [[1, 0, 0], [0, np.cos(pitch), -np.sin(pitch)],
         [0, np.sin(pitch), np.cos(pitch)]]
    )
    rotated = points @ (rotation_x @ rotation_y).T
    focal_length = float(max(width, height))
    projected = (
        focal_length * rotated[:, :2] / (focal_length + rotated[:, 2, None])
    )
    projected -= projected.min(axis=0)
    output_size = tuple(int(size) for size in np.ceil(projected.max(axis=0) + 1))
    matrix = cv2.getPerspectiveTransform(source, projected.astype(np.float32))

    # Interpolate premultiplied colors to avoid dark fringes at transparent edges.
    pixels = np.asarray(image).astype(np.float32) / 255
    pixels[:, :, :3] *= pixels[:, :, 3:4]
    warped = cv2.warpPerspective(
        pixels, matrix, output_size, flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0),
    )
    alpha = warped[:, :, 3:4]
    np.divide(warped[:, :, :3], alpha, out=warped[:, :, :3], where=alpha > 0)
    return Image.fromarray(np.rint(np.clip(warped, 0, 1) * 255).astype(np.uint8))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Tilt one or more images as flat planes; save transparent PNGs.",
        epilog='Example: python transform.py photo.jpg --yaw 15 --pitch -5',
    )
    parser.add_argument("images", nargs="+", type=Path, help="input image paths")
    parser.add_argument(
        "--yaw", type=angle, default=0, metavar="DEGREES",
        help="horizontal viewing angle, -20 to +20 (default: 0)",
    )
    parser.add_argument(
        "--pitch", type=angle, default=0, metavar="DEGREES",
        help="vertical viewing angle, -20 to +20 (default: 0)",
    )
    parser.add_argument(
        "--output-dir", type=Path, default=Path("transformed"),
        help="destination directory (default: transformed); existing files are not overwritten",
    )
    args = parser.parse_args(argv)
    outputs = [args.output_dir / f"{path.stem}_view.png" for path in args.images]
    seen = set()
    for source, output in zip(args.images, outputs):
        if not source.is_file():
            parser.error(f"input file not found: {source}")
        if output.resolve() in seen:
            parser.error(f"multiple inputs would produce the same output: {output}")
        if output.exists():
            parser.error(f"output already exists: {output}; choose another --output-dir")
        seen.add(output.resolve())

    try:
        args.output_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        print(f"Error creating output directory: {exc}", file=sys.stderr)
        return 1

    failed = False
    for source, output in zip(args.images, outputs):
        try:
            with Image.open(source) as image:
                result = transform_image(image, args.yaw, args.pitch)
            with output.open("xb") as destination:
                result.save(destination, format="PNG")
            print(f"{source} -> {output}")
        except (OSError, ValueError, cv2.error) as exc:
            print(f"Error processing {source}: {exc}", file=sys.stderr)
            failed = True
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
