import { URLExt } from '@jupyterlab/coreutils';

import { ServerConnection } from '@jupyterlab/services';

/**
 * Call the server extension
 *
 * @param endPoint API REST end point for the extension
 * @param init Initial values for the request
 * @returns The response body interpreted as JSON
 */
export async function requestAPI<T>(
  endPoint = '',
  init: RequestInit = {}
): Promise<T> {
  // Make request to Jupyter API
  const settings = ServerConnection.makeSettings();
  const requestUrl = URLExt.join(
    settings.baseUrl,
    'jupyterlab-tabular-data-viewer-extension', // our server extension's API namespace
    endPoint
  );

  let response: Response;
  try {
    response = await ServerConnection.makeRequest(requestUrl, init, settings);
  } catch (error) {
    throw new ServerConnection.NetworkError(error as any);
  }

  let data: any = await response.text();

  if (data.length > 0) {
    try {
      data = JSON.parse(data);
    } catch {
      console.log('Not a JSON response body.', response);
    }
  }

  if (!response.ok) {
    // The backend reports failures as {"error": "..."}; without picking that
    // up first, every 400 stringified to "[object Object]" in the UI.
    const error = new ServerConnection.ResponseError(
      response,
      data?.error || data?.message || data
    );
    throw Object.assign(error, { data });
  }

  return data;
}

/**
 * One histogram bin: a formatted axis label and the rows that fall in it
 */
export interface IHistogramBin {
  label: string;
  count: number;
}

/**
 * Histogram of a numeric, temporal or blob-size distribution
 */
export interface IHistogram {
  bins: IHistogramBin[];
}

/**
 * Column statistics interface
 */
export interface IColumnStats {
  column_name: string;
  data_type: string;
  total_rows: number;
  non_null_count: number;
  non_null_percentage: number;
  null_count: number;
  null_percentage: number;
  // Absent for a binary placeholder column, whose values are placeholder text
  unique_count?: number;
  unique_percentage?: number;
  // Numeric and temporal distributions
  histogram?: IHistogram;
  // Blob size aggregates and their log2 histogram
  size_min?: number;
  size_q1?: number;
  size_median?: number;
  size_q3?: number;
  size_max?: number;
  size_mean?: number;
  size_std_dev?: number;
  size_total?: number;
  size_histogram?: IHistogram;
  // Numeric stats
  min_value?: number;
  q1?: number;
  q3?: number;
  max_value?: number;
  mean?: number;
  median?: number;
  std_dev?: number;
  outlier_count?: number;
  outlier_percentage?: number;
  outlier_lower_bound?: number;
  outlier_upper_bound?: number;
  // Boolean stats
  true_count?: number;
  false_count?: number;
  // String stats
  most_common_value?: string;
  most_common_count?: number;
  top_share?: number;
  min_length?: number;
  max_length?: number;
  avg_length?: number;
  // Date stats
  earliest_date?: string;
  latest_date?: string;
  date_range_days?: number;
  time_of_day_min?: string;
  time_of_day_max?: string;
  // Time stats
  earliest_time?: string;
  latest_time?: string;
  time_range_seconds?: number;
}

/**
 * Fetch column statistics from the backend
 *
 * @param filePath Path to the data file
 * @param columnName Name of column to analyze
 * @param sheet Active sheet name (optional, multi-sheet Excel only)
 * @returns Column statistics
 */
export async function fetchColumnStats(
  filePath: string,
  columnName: string,
  sheet?: string | null
): Promise<IColumnStats> {
  const body: Record<string, unknown> = {
    path: filePath,
    columnName: columnName
  };
  if (sheet) {
    body.sheet = sheet;
  }
  return requestAPI<IColumnStats>('column-stats', {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

/**
 * Unique values interface
 */
export interface IUniqueValues {
  values: string[];
  counts: number[];
  limit: number;
  total_count: number;
}

/**
 * Fetch unique values for a column from the backend
 *
 * @param filePath Path to the data file
 * @param columnName Name of column to get unique values for
 * @param limit Maximum number of unique values to return
 * @param sheet Active sheet name (optional, multi-sheet Excel only)
 * @returns Unique values
 */
export async function fetchUniqueValues(
  filePath: string,
  columnName: string,
  limit: number = 100,
  sheet?: string | null
): Promise<IUniqueValues> {
  const body: Record<string, unknown> = {
    path: filePath,
    columnName: columnName,
    limit: limit
  };
  if (sheet) {
    body.sheet = sheet;
  }
  return requestAPI<IUniqueValues>('unique-values', {
    method: 'POST',
    body: JSON.stringify(body)
  });
}
