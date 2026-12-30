//! Cooperative cancellation plus a wall-clock deadline, shared by clones.
use crate::error::{CoreError, CoreResult, ErrorKind};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Instant;

#[derive(Clone, Debug)]
pub struct Stop {
    cancelled: Arc<AtomicBool>,
    deadline: Instant,
}

impl Stop {
    pub fn new(deadline: Instant) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline,
        }
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    /// Cancellation takes precedence over an expired deadline.
    pub fn check(&self) -> CoreResult<()> {
        if self.is_cancelled() {
            return Err(CoreError::new(ErrorKind::Cancelled, "cancelled"));
        }
        if Instant::now() >= self.deadline {
            return Err(CoreError::new(ErrorKind::Deadline, "deadline exceeded"));
        }
        Ok(())
    }

    /// The raw flag for gix APIs that poll an `AtomicBool`. Deadlines are not visible
    /// through it; callers check `check()` between phases.
    pub fn flag(&self) -> Arc<AtomicBool> {
        self.cancelled.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorKind;
    use std::time::{Duration, Instant};

    #[test]
    fn cloned_token_cancels_existing_work() {
        let token = Stop::new(Instant::now() + Duration::from_secs(30));
        let running = token.clone();
        assert_eq!(running.check(), Ok(()));
        token.cancel();
        assert_eq!(running.check().unwrap_err().kind, ErrorKind::Cancelled);
    }

    #[test]
    fn cancellation_wins_over_an_expired_deadline() {
        let token = Stop::new(Instant::now());
        assert_eq!(token.check().unwrap_err().kind, ErrorKind::Deadline);
        token.cancel();
        assert_eq!(token.check().unwrap_err().kind, ErrorKind::Cancelled);
    }
}
