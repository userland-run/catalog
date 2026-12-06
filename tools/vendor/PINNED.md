# Vendored from userland-run/nano

The conformance runner (`tools/nano-conformance.mjs`) answers the guest's
forwarded syscalls with nano's own single-process dispatcher and MemFS, copied
verbatim at their nano paths under `nano/`. Re-sync at every nano release the
runtime lock (`tools/nano-runtime.lock.json` `elf`) moves to, and re-pin
`tools/nano-syscalls.json`:

    bash tools/vendor/sync-nano.sh v1.2.3

nano ref: `v1.0.0-rc.5`

| file | sha256 |
|------|--------|
| nano/test/lib/harness-fs.mjs | 795ccac38ee4f8bb6583b01a4d98eb18de3ce856b376f91dbccb1b22e5d52c84 |
| nano/runners/riscv/host/vectored.mjs | 25d4657353d9c486d984ff4ee9d5045830e8229d892ef5938309200896d3fe40 |
| nano/runners/riscv/host/utimens.mjs | ee09ce09c50675ab8759f3dac1d0ed3101b4db997edb3d3f9d67fb142020fa89 |
| nano/runners/riscv/host/statfs.mjs | 4e7a7920b8030fe3c932a2ed1ab405775e532c87dcadcd7e68e501c1b4799c90 |
| nano/kernel/vfs/memfs.mjs | 1b504d0911c4f22b2311e7001990e285afcbd9ccb7912d070640d89d5c195d8a |
| nano/kernel/errno.mjs | 91a9dc575b05241b90997e40f81e765814f670ad060555d4fc3aa90a4fdc93db |
