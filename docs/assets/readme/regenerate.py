"""Regenerate the README light-theme variants with VTracer 0.6.15 and Scour 0.38.2."""

import base64
from pathlib import Path
import subprocess
import xml.etree.ElementTree as ET

import vtracer


SVG = "{http://www.w3.org/2000/svg}"
XLINK = "{http://www.w3.org/1999/xlink}"
LIGHT_VARIANTS = ("01-project", "03-legat", "05-ticker", "06-orchestrator-map")
BACKING = "#0d1117"


def trace_image(image):
    mime, encoded = image.attrib[XLINK + "href"].split(",", 1)
    if mime != "data:image/png;base64":
        raise ValueError("Expected an embedded PNG in the film export")
    png = base64.b64decode(encoded, validate=True)
    # The larger stopwatch image has fine tick marks and lettering.
    speckle = 2 if int(image.attrib["width"]) > 384 else 16
    vector = vtracer.convert_raw_image_to_svg(
        png, img_format="png", colormode="color", hierarchical="stacked",
        mode="spline", filter_speckle=speckle, color_precision=4,
        layer_difference=20, path_precision=1,
    )
    group = ET.Element(SVG + "g", id=image.attrib["id"])
    group.extend(ET.fromstring(vector))
    return group


def regenerate(source, destination):
    root = ET.parse(source).getroot()
    for parent in list(root.iter()):
        for index, child in enumerate(list(parent)):
            if child.tag == SVG + "image":
                parent.remove(child)
                parent.insert(index, trace_image(child))

    # Paint behind the original shapes and caption outlines.
    root.insert(0, ET.Element(SVG + "rect", width="100%", height="100%", fill=BACKING))
    subprocess.run(
        ["scour", "--quiet", "--strip-xml-prolog", "--enable-id-stripping",
         "--shorten-ids", "--create-groups", "--no-line-breaks",
         "--set-precision=4", "-o", str(destination)],
        input=ET.tostring(root),
        check=True,
    )


def main():
    ET.register_namespace("", SVG[1:-1])
    ET.register_namespace("xlink", XLINK[1:-1])
    destination = Path(__file__).resolve().parent
    source = destination.parents[2] / "public/brand/schemes/en"
    for name in LIGHT_VARIANTS:
        regenerate(source / f"{name}.svg", destination / f"{name}-on-dark.svg")


if __name__ == "__main__":
    main()
