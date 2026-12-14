use std::sync::{Mutex, MutexGuard};

/// Recover the guarded value after a panic while making the degraded state
/// visible. Callers with authorization or irreversible-operation state should
/// still apply their own fail-closed rules.
pub(crate) fn recover_lock<'a, T>(mutex: &'a Mutex<T>, name: &'static str) -> MutexGuard<'a, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => {
            tracing::warn!(mutex = name, "mutex was poisoned; recovering guarded value");
            poisoned.into_inner()
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::recover_lock;

    #[test]
    fn poisoned_mutex_recovers_the_guarded_value_without_panicking_again() {
        let value = Arc::new(Mutex::new(7_u8));
        let poison = Arc::clone(&value);
        let _ = std::thread::spawn(move || {
            let _guard = poison.lock().unwrap();
            panic!("poison test mutex");
        })
        .join();

        assert!(value.is_poisoned());
        *recover_lock(&value, "test-value") = 9;
        assert_eq!(*recover_lock(&value, "test-value"), 9);
    }
}
