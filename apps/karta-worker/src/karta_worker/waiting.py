"""How long a job may wait in Hatchet before it starts (D-215)."""

from datetime import timedelta

# Hatchet's own limit is 5 minutes, and then the run is dropped without having started.
# A job waits longer than that when the worker is busy or away, or when others have
# their turn first. Scheduled tasks don't use this: the next run comes by itself.
WAIT_LIMIT = timedelta(hours=24)
# A load waits for the person's own earlier ones as well (D-223): with the defaults, 100
# loads of 2 hours each, 4 at a time, are through in 50 hours.
LOAD_WAIT_LIMIT = timedelta(hours=72)
