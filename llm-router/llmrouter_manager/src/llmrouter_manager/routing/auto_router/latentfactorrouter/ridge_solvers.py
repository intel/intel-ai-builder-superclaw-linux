# SPDX-License-Identifier: Apache-2.0
"""Ridge and SVD solvers and helpers for the latent-factor models in ``latent_factor_model``."""

from __future__ import annotations

from typing import Dict, List, Optional, Tuple

import numpy as np
from scipy import linalg


def _weighted_ridge_col_wise(
    E: np.ndarray,
    Y: np.ndarray,
    mask: np.ndarray,
    alpha: float,
    weights: np.ndarray,
) -> np.ndarray:
    """Column-wise weighted ridge: ``Eᵀ W E + αI = Eᵀ W y`` per column.

    Activated by the optional ``weights`` argument to
    ``LatentFactorModel._solve_ridge_col_wise``. Deliberately a separate function
    (not folded into the unweighted code path) so the unweighted baseline runs
    byte-identical to its pre-spec behaviour — see ``evaluation_spec.md`` §7.1.

    Parameters
    ----------
    E : (n_samples, D)
    Y : (n_samples, n_cols)
    mask : (n_samples, n_cols) bool, True where Y observed.
    alpha : ridge strength.
    weights : (n_samples,) non-negative per-row weights. Zero entries fully
        suppress a row in the solve; the global scale of ``weights`` interacts
        with ``alpha`` (doubling weights ≈ halving alpha) so callers are
        expected to keep weights on a stable scale, typically with
        ``mean(weights) ≈ 1``.
    """
    D = E.shape[1]
    n_cols = Y.shape[1]
    L = np.zeros((D, n_cols))
    reg = alpha * np.eye(D)

    w = np.asarray(weights, dtype=E.dtype).reshape(-1)
    if w.shape[0] != E.shape[0]:
        raise ValueError(
            f"weights length {w.shape[0]} does not match n_samples {E.shape[0]}"
        )

    for j in range(n_cols):
        col_mask = mask[:, j]
        if not col_mask.any():
            L[:, j] = 0.0
            continue

        E_obs = E[col_mask]
        y_obs = Y[col_mask, j]
        w_obs = w[col_mask]

        # Skip rows with zero weight entirely (avoids degenerate rows
        # contributing nothing while still consuming a matrix slot).
        nz = w_obs > 0
        if not nz.any():
            L[:, j] = 0.0
            continue
        E_obs, y_obs, w_obs = E_obs[nz], y_obs[nz], w_obs[nz]

        # Eᵀ W E and Eᵀ W y, formed without materializing diag(W).
        Ew = E_obs * w_obs[:, None]
        EtWE = Ew.T @ E_obs
        EtWy = Ew.T @ y_obs
        try:
            L[:, j] = linalg.solve(EtWE + reg, EtWy, assume_a="sym")
        except linalg.LinAlgError:
            L[:, j] = linalg.lstsq(EtWE + reg, EtWy)[0]
    return L


def _get_observed_entries(P: np.ndarray, C: np.ndarray) -> np.ndarray:
    """Return row/col indices of all entries observed in *either* P or C.

    A sample (q, l) is considered observed when at least one of P[q,l] or
    C[q,l] is not NaN. Returns an integer array of shape (N, 2).
    """
    obs_p = ~np.isnan(P)
    obs_c = ~np.isnan(C)
    obs = obs_p | obs_c
    rows, cols = np.where(obs)
    return np.column_stack([rows, cols])


def _mask_matrix(M: np.ndarray, entry_indices: np.ndarray) -> np.ndarray:
    """Return a copy of M with all entries NOT in entry_indices set to NaN."""
    M_masked = np.full_like(M, np.nan)
    rows, cols = entry_indices[:, 0], entry_indices[:, 1]
    M_masked[rows, cols] = M[rows, cols]
    return M_masked


def _rmse_on_entries(
    pred: np.ndarray,
    truth: np.ndarray,
    entry_indices: np.ndarray,
) -> float:
    """Compute RMSE between pred and truth at the given (row, col) entries."""
    rows, cols = entry_indices[:, 0], entry_indices[:, 1]
    t = truth[rows, cols]
    p = pred[rows, cols]
    valid = ~np.isnan(t)
    if valid.sum() == 0:
        return float("nan")
    return float(np.sqrt(np.mean((p[valid] - t[valid]) ** 2)))


def _svd_precompute(E: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Full economy SVD of E.

    Returns U (Q, D), sigma (D,), Vt (D, D).
    Uses economy SVD so U is (Q, min(Q,D)), sigma has min(Q,D) values.
    """
    U, sigma, Vt = np.linalg.svd(E, full_matrices=False)
    return U, sigma, Vt


def _svd_design(U: np.ndarray, sigma: np.ndarray, d: int) -> np.ndarray:
    """Return the d-dimensional PCA design matrix E_d = U[:,:d] * sigma[:d].

    Shape: (Q, d). This is O(1) — just a view + elementwise scale.
    """
    return U[:, :d] * sigma[:d]


def _svd_masked_ridge(
    U: np.ndarray,
    sigma: np.ndarray,
    d: int,
    Y: np.ndarray,
    mask: np.ndarray,
    alpha: float,
) -> np.ndarray:
    """Ridge solve in the d-dimensional PCA subspace, handling NaN entries.

    The design matrix is implicitly A = U[:,:d] * sigma[:d] (Q, d).
    For each column l of Y, solves in the d-dim subspace using only
    observed (non-NaN) rows.

    Returns X of shape (d, Y.shape[1]).

    Speed advantage: the system is d×d instead of D×D, and for large D
    with d << D this is O((d/D)³) cheaper per column.
    """
    A = _svd_design(U, sigma, d)
    D_d = d
    X = np.zeros((D_d, Y.shape[1]))
    regularization = alpha * np.eye(D_d)

    for l in range(Y.shape[1]):
        col_mask = mask[:, l]
        if not col_mask.any():
            X[:, l] = 0.0
            continue
        A_obs = A[col_mask]
        y_obs = Y[col_mask, l]
        try:
            X[:, l] = linalg.solve(A_obs.T @ A_obs + regularization, A_obs.T @ y_obs, assume_a="sym")
        except linalg.LinAlgError:
            X[:, l] = linalg.lstsq(A_obs.T @ A_obs + regularization, A_obs.T @ y_obs)[0]
    return X


def _svd_masked_ridge_weighted(
    U: np.ndarray,
    sigma: np.ndarray,
    d: int,
    Y: np.ndarray,
    mask: np.ndarray,
    alpha: float,
    weights: np.ndarray,
) -> np.ndarray:
    """Weighted variant of :func:`_svd_masked_ridge`.

    Solves the per-column weighted ridge ``Aᵀ W A + αI = Aᵀ W y`` in the rank-d
    SVD subspace, where ``A = U[:,:d] * sigma[:d]`` and ``W = diag(weights)``
    restricted to observed rows. Same shape, same back-projection rules as the
    unweighted version — only the normal equations gain ``W``.

    Used by ``LatentFactorModelWithCV._fit_ridge`` at the **final refit only**
    (per evaluation_spec.md §5, CV folds remain unweighted).
    """
    A = _svd_design(U, sigma, d)
    X = np.zeros((d, Y.shape[1]))
    reg = alpha * np.eye(d)
    w = np.asarray(weights, dtype=A.dtype).reshape(-1)
    for l in range(Y.shape[1]):
        col_mask = mask[:, l]
        if not col_mask.any():
            X[:, l] = 0.0
            continue
        A_obs = A[col_mask]
        y_obs = Y[col_mask, l]
        w_obs = w[col_mask]
        nz = w_obs > 0
        if not nz.any():
            X[:, l] = 0.0
            continue
        A_obs, y_obs, w_obs = A_obs[nz], y_obs[nz], w_obs[nz]
        Aw = A_obs * w_obs[:, None]
        AtWA = Aw.T @ A_obs
        AtWy = Aw.T @ y_obs
        try:
            X[:, l] = linalg.solve(AtWA + reg, AtWy, assume_a="sym")
        except linalg.LinAlgError:
            X[:, l] = linalg.lstsq(AtWA + reg, AtWy)[0]
    return X


def _ternary_search_log(
    f: "callable",
    lo: int,
    hi: int,
    tol: int = 3,
    max_iter: int = 25,
    history: Optional[List] = None,
) -> int:
    """Find integer argmin of f on [lo, hi] via ternary search on log scale.

    Assumes f is approximately unimodal (holds empirically for CV loss vs d).
    Operates on log(d) so each step halves the log-scale interval regardless
    of the absolute range — equally efficient for d ∈ [8, 16] or [8, 900].
    """
    log_lo = np.log(max(lo, 1))
    log_hi = np.log(hi)
    cache: Dict[int, float] = {}

    def _eval(d: int) -> float:
        d = int(np.clip(d, lo, hi))
        if d not in cache:
            cache[d] = f(d)
            if history is not None:
                history.append((d, cache[d]))
        return cache[d]

    for _ in range(max_iter):
        span = np.exp(log_hi) - np.exp(log_lo)
        if span <= tol:
            break
        m1 = int(round(np.exp(log_lo + (log_hi - log_lo) / 3)))
        m2 = int(round(np.exp(log_hi - (log_hi - log_lo) / 3)))
        m1 = max(lo, min(m1, hi))
        m2 = max(lo, min(m2, hi))
        if m1 == m2:
            m2 = min(m1 + 1, hi)
        if _eval(m1) <= _eval(m2):
            log_hi = np.log(max(m2, 1))
        else:
            log_lo = np.log(max(m1, 1))

    mid = int(round(np.exp((log_lo + log_hi) / 2)))
    mid = int(np.clip(mid, lo, hi))
    _eval(mid)
    return min(cache, key=cache.__getitem__)



def _augment_embedding(
    E: np.ndarray,
    noise_std: float = 0.01,
    seed: Optional[int] = None,
) -> np.ndarray:
    """Add Gaussian noise to embedding matrix for data augmentation.

    Parameters
    ----------
    E : np.ndarray, shape (n_samples, embed_dim)
        Input embedding matrix.
    noise_std : float
        Standard deviation of Gaussian noise (relative to embedding norm).
    seed : int, optional
        Random seed for reproducibility.

    Returns
    -------
    np.ndarray
        Augmented embedding matrix (same shape as input).
    """
    if noise_std <= 0:
        return E

    rng = np.random.default_rng(seed)
    emb_norm = np.linalg.norm(E, axis=1, keepdims=True)
    emb_norm = np.maximum(emb_norm, 1e-8)
    noise = rng.normal(0, noise_std * emb_norm, size=E.shape).astype(E.dtype)
    return E + noise
