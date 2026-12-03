import lzma
import sys
import tarfile
from pathlib import Path, PurePosixPath


BUFFER_SIZE = 256 * 1024


def pack(stage: Path, members: Path, output: Path) -> None:
    # Group similar files in one XZ stream instead of compressing each ZIP entry
    # separately. The x86 filter is reversible and improves native DLL compression.
    names = sorted(
        members.read_text(encoding="utf-8").rstrip("\n").split("\n"),
        key=lambda name: (not name.endswith("/"), PurePosixPath(name).suffix.lower(), name),
    )
    filters = [
        {"id": lzma.FILTER_X86},
        {"id": lzma.FILTER_LZMA2, "preset": 8},  # 32 MiB dictionary, within the host's limit.
    ]
    expected = {}
    with lzma.open(output, "xb", filters=filters) as compressed:
        with tarfile.open(fileobj=compressed, mode="w|", format=tarfile.USTAR_FORMAT, bufsize=BUFFER_SIZE) as archive:
            for name in names:
                info = tarfile.TarInfo(name)
                if name.endswith("/"):
                    info.type = tarfile.DIRTYPE
                    info.mode = 0o755
                    archive.addfile(info)
                else:
                    with (stage / name).open("rb") as source:
                        info.size = source.seek(0, 2)
                        source.seek(0)
                        archive.addfile(info, source)
                expected[name.rstrip("/")] = (info.type, info.size)

    with lzma.open(output, "rb") as decoded:
        with tarfile.open(fileobj=decoded, mode="r:", stream=True) as archive:
            for member in archive:
                if expected.pop(member.name, None) != (member.type, member.size):
                    raise ValueError(f"Unexpected TAR entry: {member.name}")
        if expected:
            raise ValueError("TAR entry set differs from the staged tree")
        # Finish decoding so XZ's integrity check and footer are read too.
        if any(decoded.read(tarfile.RECORDSIZE + 1)) or decoded.read(1):
            raise ValueError("Unexpected data after the TAR terminator")


if __name__ == "__main__":
    pack(*(Path(arg) for arg in sys.argv[1:]))
