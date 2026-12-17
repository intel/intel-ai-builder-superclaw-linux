# SPDX-License-Identifier: Apache-2.0
"""Synthetic Chinese PDF fixtures for the converter and UX tests."""

import zlib

PDF_LINE_CHARS = 40


def _to_unicode_cmap() -> bytes:
    # Codes are UCS-2 under UniGB-UCS2-H, so the map is the identity; bfrange blocks hold at most 100 entries.
    ranges = [f"<{high:02X}00> <{high:02X}FF> <{high:02X}00>" for high in range(256)]
    blocks = "".join(f"{len(chunk)} beginbfrange\n" + "\n".join(chunk) + "\nendbfrange\n"
                     for chunk in (ranges[start:start + 100] for start in range(0, len(ranges), 100)))
    return ("/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n"
            "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"
            "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n"
            "1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n"
            f"{blocks}endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n").encode("ascii")


def pdf(pages: list[list[str]]) -> bytes:
    """A PDF whose text uses the standard Chinese font STSong-Light, with a ToUnicode map so readers extract it.

    Each page is a list of lines of at most PDF_LINE_CHARS characters from the Basic Multilingual Plane.
    """
    objects: list[bytes] = []

    def add(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    def stream(data: bytes) -> bytes:
        packed = zlib.compress(data)
        return f"<< /Length {len(packed)} /Filter /FlateDecode >>\nstream\n".encode() + packed + b"\nendstream"

    catalog = add(b"")
    pages_id = add(b"")
    to_unicode = add(stream(_to_unicode_cmap()))
    descriptor = add(b"<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880] "
                     b"/ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 93 >>")
    # Half-width Latin CIDs of Adobe-GB1 get width 500 so extractors do not split ASCII runs with spaces.
    cid_font = add(f"<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light "
                   f"/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor {descriptor} 0 R "
                   f"/DW 1000 /W [1 95 500 814 939 500 7716 7810 500] >>".encode())
    font = add(f"<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H "
               f"/DescendantFonts [{cid_font} 0 R] /ToUnicode {to_unicode} 0 R >>".encode())
    kids: list[int] = []
    for lines in pages:
        operations = ["BT", "/F1 11 Tf", "17 TL", "50 790 Td"]
        operations += [f"<{line.encode('utf-16-be').hex().upper()}> Tj T*" for line in lines]
        operations.append("ET")
        content = add(stream("\n".join(operations).encode("ascii")))
        kids.append(add(f"<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 595 842] "
                        f"/Resources << /Font << /F1 {font} 0 R >> >> /Contents {content} 0 R >>".encode()))
    objects[catalog - 1] = f"<< /Type /Catalog /Pages {pages_id} 0 R >>".encode()
    objects[pages_id - 1] = (f"<< /Type /Pages /Kids [{' '.join(f'{kid} 0 R' for kid in kids)}] "
                             f"/Count {len(kids)} >>").encode()

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: list[int] = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    out += "".join(f"{offset:010d} 00000 n \n" for offset in offsets).encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root {catalog} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)
