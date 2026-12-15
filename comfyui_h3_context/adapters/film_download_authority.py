"""Factory-owned authority for saving the assembled film exactly as it is stored.

The film is never re-encoded. Nothing is sent before a private copy of the one aggregate member has
matched the receipt's link, identity, length and digest checks.
"""

from __future__ import annotations

from dataclasses import InitVar, dataclass, field

from ..core.av_reconstruction import (
    AVOutputKind,
    AVReconstructionReceipt,
    qualified_av_limits,
)
from .av_reconstruction_media import QualifiedAVMediaAdapter
from .av_reconstruction_store import PrivateAVReconstructionStore
from .media_subprocess import CancellationProbe, OwnedOutputLease

#: The assembly's own output bound; a member above it was never a film this product assembled.
MAX_FILM_DOWNLOAD_BYTES = qualified_av_limits().max_aggregate_output_bytes

_FACTORY_TOKEN = object()


@dataclass(frozen=True, slots=True, eq=False)
class FilmDownloadSource:
    """One assembled film this process can send; never serialized, printed or compared by value."""

    opaque_output_handle: str
    byte_length: int
    receipt_fingerprint: str = field(repr=False)
    _native_output_handle: str = field(repr=False)
    _receipt: AVReconstructionReceipt = field(repr=False)
    _store: PrivateAVReconstructionStore = field(repr=False)
    _adapter: QualifiedAVMediaAdapter = field(repr=False)
    _token: InitVar[object | None] = None

    def __post_init__(self, _token: object | None) -> None:
        if _token is not _FACTORY_TOKEN:
            raise TypeError("film download source must be built by its factory")

    def is_retained(self) -> bool:
        """Whether the receipt and the member still exist; reads no content and takes no lock."""

        return self._store.selected_output_present(self._receipt, self._native_output_handle)

    def scratch_has_room(self) -> bool:
        return self._adapter.film_scratch_has_room(self.byte_length)

    def copy_to_lease(
        self,
        *,
        deadline: float,
        cancellation: CancellationProbe | None,
    ) -> OwnedOutputLease:
        """Return a private verified copy that the caller owns and must release."""

        lease = self._adapter.create_film_lease()
        try:
            # CRITICAL: send this copy, never the stored member's path. The copy is what the
            # store verified; the member can be altered or replaced after any earlier check.
            self._store.copy_selected_output(
                self._receipt,
                self._native_output_handle,
                lease,
                maximum_bytes=MAX_FILM_DOWNLOAD_BYTES,
                deadline=deadline,
                cancellation=cancellation,
            )
        except BaseException:
            if not lease.released:
                lease.release()
            raise
        return lease


def build_film_download_source(
    *,
    receipt: AVReconstructionReceipt,
    store: PrivateAVReconstructionStore,
    adapter: QualifiedAVMediaAdapter,
    opaque_output_handle: str,
) -> FilmDownloadSource:
    """Mint for the receipt's one aggregate member; its content is verified when it is copied."""

    if (
        type(receipt) is not AVReconstructionReceipt
        or type(store) is not PrivateAVReconstructionStore
        or type(adapter) is not QualifiedAVMediaAdapter
        or type(opaque_output_handle) is not str
    ):
        raise TypeError("film download source type")
    aggregates = [item for item in receipt.outputs if item.kind is AVOutputKind.RECONSTRUCTION_FULL]
    if len(aggregates) != 1 or aggregates[0].byte_length > MAX_FILM_DOWNLOAD_BYTES:
        raise ValueError("film_download_source_ineligible")
    return FilmDownloadSource(
        opaque_output_handle=opaque_output_handle,
        byte_length=aggregates[0].byte_length,
        receipt_fingerprint=receipt.fingerprint,
        _native_output_handle=aggregates[0].handle,
        _receipt=receipt,
        _store=store,
        _adapter=adapter,
        _token=_FACTORY_TOKEN,
    )


__all__ = [
    "MAX_FILM_DOWNLOAD_BYTES",
    "FilmDownloadSource",
    "build_film_download_source",
]
