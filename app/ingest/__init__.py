class AcquisitionError(Exception):
    """A track could not be added; the text is shown to the user."""


from ingest.queue import manager

__all__ = ["manager", "AcquisitionError"]
