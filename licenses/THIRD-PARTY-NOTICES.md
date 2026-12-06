# OpenKeg 1.0.0 third-party notices

OpenKeg's MIT license is in `../LICENSE.txt`. The following components retain their upstream terms. `../build-manifest.json` records the shipped npm dependency closure, versions, registry sources and lockfile integrity. See each package's license and notice files alongside its code in `../node_modules` or `../runtime/image-decoder/node_modules`.

| Component | Version and source | Shipped notices or source |
| --- | --- | --- |
| Node.js Windows x64, including dependencies and notices | [26.14.0 LTS](https://nodejs.org/en/blog/release/v26.14.0) · [official source and binaries](https://nodejs.org/dist/v26.14.0/) | `Node-LICENSE.txt` covers both bundled executables. |
| Three.js browser modules | [0.187.0](https://github.com/mrdoob/three.js/tree/r187) | `Three-LICENSE.txt` (MIT). |
| selfsigned and its dependencies | [5.5.0](https://www.npmjs.com/package/selfsigned/v/5.5.0) | Package notices and pinned source tarballs listed in the build manifest. |
| sharp and its Windows x64 native binary | [0.35.6](https://github.com/lovell/sharp/tree/v0.35.6) | `sharp/LICENSE` and `@img/sharp-win32-x64/LICENSE` contain Apache 2.0. The native package declares `Apache-2.0 AND LGPL-3.0-or-later`. The full LGPL 3.0 and incorporated GPL 3.0 texts are included as `FFmpeg-LICENSE.txt` and `GPLv3.txt`. Windows DLL component versions are in `@img/sharp-win32-x64/versions.json`, and the DLLs remain separate for replacement. [libvips 8.18.8 source](https://github.com/libvips/libvips/tree/v8.18.8) · [provider build scripts and component sources](https://github.com/lovell/sharp-libvips/releases/tag/v1.3.5). |
| FFmpeg and FFprobe shared Windows x64 build | [n9.1-7-gb19b76de55-20261130](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45) | `FFmpeg-NOTICE.txt`, `FFmpeg-LICENSE.txt`, `GPLv3.txt`, matching FFmpeg source and provider build recipes. |

OpenKeg uses Windows system fonts such as Segoe UI, Microsoft JhengHei and Georgia when available. The ZIP contains no font files. The scenery styling and dice artwork in the shipped UI use the project's CSS and procedural rendering. The design-reference pack, developer tools and test fixtures are outside the portable ZIP.
