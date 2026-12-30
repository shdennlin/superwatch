//! Core error kinds and their explicit mapping to wire issue codes.
use crate::model::{Issue, IssueCode};
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrorKind {
    InvalidRoot,
    InvalidRevision,
    InvalidRequest,
    MissingObject,
    MissingRef,
    Uninitialized,
    Detached,
    Unborn,
    Shallow,
    Cancelled,
    Deadline,
    DepthLimit,
    PathEscape,
    Encoding,
    Unsupported,
    ChangedDuringRead,
    Corrupt,
    Io,
}

impl ErrorKind {
    /// Explicit mapping; adding a kind forces a decision here instead of string casting.
    pub fn issue_code(self) -> IssueCode {
        match self {
            Self::InvalidRoot => IssueCode::InvalidRoot,
            Self::InvalidRevision => IssueCode::InvalidRevision,
            Self::InvalidRequest => IssueCode::InvalidRequest,
            Self::MissingObject => IssueCode::MissingObject,
            Self::MissingRef => IssueCode::MissingRef,
            Self::Uninitialized => IssueCode::Uninitialized,
            Self::Detached => IssueCode::Detached,
            Self::Unborn => IssueCode::Unborn,
            Self::Shallow => IssueCode::Shallow,
            Self::Cancelled => IssueCode::Cancelled,
            Self::Deadline => IssueCode::Deadline,
            Self::DepthLimit => IssueCode::DepthLimit,
            Self::PathEscape => IssueCode::PathEscape,
            Self::Encoding => IssueCode::Encoding,
            Self::Unsupported => IssueCode::Unsupported,
            Self::ChangedDuringRead => IssueCode::ChangedDuringRefresh,
            Self::Corrupt => IssueCode::Corrupt,
            Self::Io => IssueCode::Io,
        }
    }

    /// Interruptions say nothing about repository data and must never be cached.
    pub fn is_interruption(self) -> bool {
        matches!(self, Self::Cancelled | Self::Deadline)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreError {
    pub kind: ErrorKind,
    pub message: String,
}

impl CoreError {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn to_issue(&self) -> Issue {
        Issue {
            code: self.kind.issue_code(),
            message: self.message.clone(),
        }
    }
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {}", self.kind, self.message)
    }
}

impl std::error::Error for CoreError {}

pub type CoreResult<T> = Result<T, CoreError>;
