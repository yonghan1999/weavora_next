# The Linux package already contains the static binary for this architecture.
FROM scratch
COPY --chmod=0555 weavora-signald /weavora-signald
COPY LICENSE ThirdPartyNotices.txt Rust-COPYRIGHT.html /licenses/
USER 65532:65532
ENTRYPOINT ["/weavora-signald"]
