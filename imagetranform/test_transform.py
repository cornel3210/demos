import contextlib
import io
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from transform import main, transform_image


class TransformTests(unittest.TestCase):
    def test_zero_angles_preserve_pixels(self):
        pixels = np.arange(120, dtype=np.uint8).reshape(5, 6, 4)
        result = transform_image(Image.fromarray(pixels))
        np.testing.assert_array_equal(np.asarray(result), pixels)

    def test_tilts_both_directions_without_clipping_corners(self):
        for yaw, pitch in [(-20, -20), (20, 20), (-20, 20), (20, -20)]:
            with self.subTest(yaw=yaw, pitch=pitch):
                image = Image.new("RGBA", (100, 80), "red")
                result = np.asarray(transform_image(image, yaw, pitch))
                self.assertGreater(result[:, :, 3].max(), 250)
                self.assertEqual(result[:, :, 3].min(), 0)
                opaque = result[:, :, 3] > 250
                self.assertTrue(np.all(result[:, :, 0][opaque] == 255))
                # Each projected edge reaches the expanded canvas boundary.
                for edge in (result[:2], result[-2:], result[:, :2], result[:, -2:]):
                    self.assertTrue(np.any(edge[:, :, 3] > 0))

    def test_invalid_angles_are_rejected(self):
        image = Image.new("RGB", (10, 10))
        for value in (-21, 21, float("nan"), float("inf")):
            for axis in ("yaw", "pitch"):
                with self.subTest(value=value, axis=axis):
                    with self.assertRaises(ValueError):
                        transform_image(image, **{axis: value})

    def test_cli_batch_and_overwrite_protection(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sources = [root / "one.png", root / "two.jpg"]
            for source in sources:
                Image.new("RGB", (60, 40), "blue").save(source)
            originals = [source.read_bytes() for source in sources]
            args = [*(str(source) for source in sources), "--yaw", "-15",
                    "--pitch", "10", "--output-dir", str(root / "output")]
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(main(args), 0)
            for source, original in zip(sources, originals):
                self.assertEqual(source.read_bytes(), original)
                with Image.open(root / "output" / f"{source.stem}_view.png") as result:
                    self.assertEqual(result.mode, "RGBA")
                    result.load()
            with contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as caught:
                    main(args)
            self.assertEqual(caught.exception.code, 2)

    def test_cli_rejects_out_of_range_angle(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as caught:
                main(["unused.png", "--yaw", "21"])
        self.assertEqual(caught.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
