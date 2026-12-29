import torch
from torch import nn


class PriceTransformer(nn.Module):
    def __init__(
        self,
        feature_count: int,
        lookback: int,
        horizon_count: int,
        width: int = 128,
        layers: int = 20,
        dropout: float = 0.1,
    ) -> None:
        super().__init__()
        if width < 4 or width % 4 or layers < 1:
            raise ValueError("Width must be a positive multiple of 4 and layers must be positive.")
        self.input = nn.Linear(feature_count, width)
        self.position = nn.Parameter(torch.zeros(1, lookback, width))
        nn.init.normal_(self.position, std=0.02)
        encoder_layer = nn.TransformerEncoderLayer(
            d_model=width,
            nhead=4,
            dim_feedforward=width * 2,
            dropout=dropout,
            batch_first=True,
            norm_first=True,
        )
        self.encoder = nn.TransformerEncoder(
            encoder_layer, num_layers=layers, enable_nested_tensor=False
        )
        for layer in self.encoder.layers:
            for parameter in layer.parameters():
                if parameter.ndim > 1:
                    nn.init.xavier_uniform_(parameter)
        self.head = nn.Sequential(nn.LayerNorm(width), nn.Linear(width, horizon_count))

    def forward(self, prices: torch.Tensor) -> torch.Tensor:
        # Every token is historical at the forecast origin; no future tokens are supplied.
        encoded = self.encoder(self.input(prices) + self.position)
        return self.head(encoded[:, -1])


class QuantizedPatchTransformer(PriceTransformer):
    def __init__(
        self,
        feature_count: int,
        lookback: int,
        horizon_count: int,
        width: int = 128,
        layers: int = 20,
        dropout: float = 0.1,
        bins: int = 6,
        patch_size: int = 5,
        patch_stride: int = 2,
        category_dim: int = 4,
        autoregressive: bool = False,
        feature_kinds: list[str] | None = None,
    ) -> None:
        if (
            bins < 2
            or category_dim < 1
            or patch_size < 1
            or not 1 <= patch_stride <= patch_size
            or lookback < patch_size
            or (lookback - patch_size) % patch_stride
        ):
            raise ValueError(
                "Invalid patch configuration; the final token must include the last bar."
            )
        tokens = (lookback - patch_size) // patch_stride + 1
        super().__init__(width, tokens, horizon_count, width, layers, dropout)
        self.raw_lookback = lookback
        self.feature_count = feature_count
        self.states = bins + 1
        self.autoregressive = autoregressive
        self.patch_size = patch_size
        self.patch_stride = patch_stride
        self.category_embeddings = nn.Embedding(feature_count * self.states, category_dim)
        self.bar_projection = nn.Linear(feature_count * category_dim, width)
        self.patch_projection = nn.Conv1d(width, width, kernel_size=patch_size, stride=patch_stride)
        self.register_buffer("feature_offsets", torch.arange(feature_count) * self.states)
        if autoregressive:
            if feature_kinds is None or len(feature_kinds) != feature_count:
                raise ValueError("Autoregressive models require each feature's categorical kind.")
            valid_states = torch.zeros(feature_count, self.states, dtype=torch.bool)
            for i, kind in enumerate(feature_kinds):
                if kind == "continuous":
                    valid_states[i, 1:] = True
                elif kind == "binary":
                    valid_states[i, :2] = True
                elif kind == "direction":
                    valid_states[i, :3] = True
                else:
                    raise ValueError("Unsupported autoregressive feature kind.")
            self.register_buffer("valid_states", valid_states)
            self.register_buffer(
                "continuous_targets",
                torch.tensor([kind == "continuous" for kind in feature_kinds], dtype=torch.bool),
            )
            self.next_state_head = nn.Linear(width, patch_stride * feature_count * self.states)

    def tokenize(self, states: torch.Tensor) -> torch.Tensor:
        if (
            states.dtype != torch.long
            or states.ndim != 3
            or states.shape[1:] != (self.raw_lookback, self.feature_count)
            or (states < 0).any()
            or (states >= self.states).any()
        ):
            raise ValueError(
                "Patch model requires valid integer feature states and the saved lookback."
            )
        embedded = self.category_embeddings(states + self.feature_offsets)
        bars = self.bar_projection(embedded.flatten(start_dim=2))
        return self.patch_projection(bars.transpose(1, 2)).transpose(1, 2)

    def encode_tokens(self, states: torch.Tensor, causal: bool) -> torch.Tensor:
        tokens = self.tokenize(states)
        mask = (
            torch.ones(
                tokens.shape[1], tokens.shape[1], dtype=torch.bool, device=tokens.device
            ).triu(1)
            if causal
            else None
        )
        return self.encoder(self.input(tokens) + self.position, mask=mask)

    def pretraining_logits(self, states: torch.Tensor) -> torch.Tensor:
        if not self.autoregressive:
            raise ValueError("This model has no autoregressive pretraining head.")
        encoded = self.encode_tokens(states, causal=True)
        logits = self.next_state_head(encoded).reshape(
            len(states), encoded.shape[1], self.patch_stride, self.feature_count, self.states
        )
        return logits.masked_fill(~self.valid_states[None, None, None], -1e9)

    def forward(self, states: torch.Tensor) -> torch.Tensor:
        return self.head(self.encode_tokens(states, causal=self.autoregressive)[:, -1])
