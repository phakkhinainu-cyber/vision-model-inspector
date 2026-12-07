"""Vehicle speed estimation: detection → tracking → road-plane calibration → km/h.

Command line: ``python -m vmi.speed --help`` (see docs/SPEED_TH.md).
"""
from .calibration import CalibrationError, GroundCalibration
from .estimator import SpeedEstimator, SpeedReading
from .tracker import IoUTracker

__all__ = ["CalibrationError", "GroundCalibration", "IoUTracker", "SpeedEstimator", "SpeedReading"]
