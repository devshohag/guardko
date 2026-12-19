# VPS Agent

Linux VPS headless daemon (Go single static binary, hardened `systemd` service).

Phase 1.1: placeholder folder only. The daemon is Phase 1.4.
Hard rule from the spec: never expose a raw root shell — strictly
allowlisted read/control commands only, connecting outbound to Cloud Brain.
