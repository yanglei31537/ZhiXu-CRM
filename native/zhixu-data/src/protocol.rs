use serde::de::{Error, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use std::fmt;
use std::marker::PhantomData;

pub const VERSION: u8 = 1;
const MAX_ROWS: usize = 5_000;
const MAX_DEPENDENCIES: usize = 8;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub v: u8,
    pub rows: Limited<Row, MAX_ROWS>,
}

// [entity, external key, target code, customer code, tax number, dependencies]
// Keys are normalized in the TypeScript caller using its existing key() function.
#[derive(Deserialize)]
pub struct Row(
    pub String,
    pub String,
    pub String,
    pub String,
    pub String,
    pub Limited<Dependency, MAX_DEPENDENCIES>,
);

// [target entity, key, scope]. An empty scope matches every customer.
type Dependency = (String, String, String);

#[derive(Serialize)]
pub struct Response {
    pub v: u8,
    pub rows: Vec<(u8, Vec<i32>)>,
}

// Limit array lengths during decoding, before allocating for an untrusted count.
pub struct Limited<T, const N: usize>(pub Vec<T>);

impl<'de, T: Deserialize<'de>, const N: usize> Deserialize<'de> for Limited<T, N> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Array<T, const N: usize>(PhantomData<T>);

        impl<'de, T: Deserialize<'de>, const N: usize> Visitor<'de> for Array<T, N> {
            type Value = Limited<T, N>;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "up to {N} elements")
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    if items.len() == N {
                        return Err(A::Error::invalid_length(N + 1, &self));
                    }
                    items.push(item);
                }
                Ok(Limited(items))
            }
        }

        deserializer.deserialize_seq(Array::<T, N>(PhantomData))
    }
}
