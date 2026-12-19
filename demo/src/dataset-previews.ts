import type { PresetId } from "./datasets";

export interface DatasetPreviewMeta {
  lines: ReadonlyArray<string>;
  githubUrl: string;
  githubLabel: string;
  downloadUrl?: string;
  downloadLabel?: string;
  presetId?: PresetId;
}

export const DATASET_PREVIEWS: Record<string, DatasetPreviewMeta> = {
  "iot-numeric-dense.csv": {
    "lines": [
      "sequence,sensor,axis_x,axis_y,axis_z,temperature,humidity,pressure,voltage,current,counter,gain,residual,channel,flags,samples",
      "0,233,0.91780086,0.83908455,-0.79803491,102.07,86.7,966.1,3.07,4.79,2330,8,2.7e-7,8,8,201",
      "1,688,0.20234674,0.16286918,0.03411468,87.36,97.7,914.7,1.07,0.65,8983,1,-6.6e-7,16,11,215",
      "2,189,0.64720522,-0.99661609,-0.30899021,-8.09,86.5,1005.9,4.79,3.79,2751,7,8e-7,8,7,26",
      "3,616,0.34132550,0.96403263,0.17060401,43.30,69.4,900.9,2.63,-3.54,3944,3,-6.3e-7,4,3,231"
    ],
    "githubUrl": "https://github.com/CyrusNuevoDia/supacsv/blob/master/datasets/prepare.ts#L313",
    "githubLabel": "View generator on GitHub",
    "presetId": "iot"
  },
  "crm-multiline-crlf.csv": {
    "lines": [
      "contact_id,company,contact,email,owner,stage,updated_at,address,notes,activity_json,follow_up,segment,licensed_seats,contract_reference",
      "C-0,\"Foundry Supply\",\"Evan Ortiz\",purchasing0@example.com,Ruben Costa,active,2025-01-01T00:00:00.000Z,\"3572 Harbor Ave, Suite 299",
      "Receiving Desk",
      "Boston, US\",\"Spoke with Evan Ortiz about the renewal terms.",
      "Customer said, \"\"Please confirm the revised paperwork before the next delivery.\"\""
    ],
    "githubUrl": "https://github.com/CyrusNuevoDia/supacsv/blob/master/datasets/prepare.ts#L215",
    "githubLabel": "View generator on GitHub",
    "presetId": "crm"
  },
  "telemetry-wide-120cols.csv": {
    "lines": [
      "rack01_temperature,rack01_drift,rack01_online,rack01_spare,rack01_sampled_at,rack01_state,rack01_pressure,rack01_load,rack02_temperature,rack02_drift,rack02_online,rack02_spare,rack02_sampled_at,rack02_state,rack02_pressure,rack02_load,rack03_temperature,rack03_drift,rack03_online,rack03_spare,rack03_sampled_at,rack03_state,rack03_pressure,rack03_load,rack04_temperature,rack04_drift,rack04_online,rack04_spare,rack04_sampled_at,rack04_state,rack04_pressure,rack04_load,rack05_temperature,rack05_drift,rack05_online,rack05_spare,rack05_sampled_at,rack05_state,rack05_pressure,rack05_load,rack06_temperature,rack06_drift,rack06_online,rack06_spare,rack06_sampled_at,rack06_state,rack06_pressure,rack06_load,rack07_temperature,rack07_drift,rack07_online,rack07_spare,rack07_sampled_at,rack07_state,rack07_pressure,rack07_load,rack08_temperature,rack08_drift,rack08_online,rack08_spare,rack08_sampled_at,rack08_state,rack08_pressure,rack08_load,rack09_temperature,rack09_drift,rack09_online,rack09_spare,rack09_sampled_at,rack09_state,rack09_pressure,rack09_load,rack10_temperature,rack10_drift,rack10_online,rack10_spare,rack10_sampled_at,rack10_state,rack10_pressure,rack10_load,rack11_temperature,rack11_drift,rack11_online,rack11_spare,rack11_sampled_at,rack11_state,rack11_pressure,rack11_load,rack12_temperature,rack12_drift,rack12_online,rack12_spare,rack12_sampled_at,rack12_state,rack12_pressure,rack12_load,rack13_temperature,rack13_drift,rack13_online,rack13_spare,rack13_sampled_at,rack13_state,rack13_pressure,rack13_load,rack14_temperature,rack14_drift,rack14_online,rack14_spare,rack14_sampled_at,rack14_state,rack14_pressure,rack14_load,rack15_temperature,rack15_drift,rack15_online,rack15_spare,rack15_sampled_at,rack15_state,rack15_pressure,rack15_load",
      "-16.639,4.61e-7,true,,2025-01-01T00:00:00.000Z,IDLE,968.2,39.1,-2.966,2.10e-7,true,,2025-01-01T00:00:00.000Z,OK,207.7,46.2,58.161,4.00e-7,false,,2025-01-01T00:00:00.000Z,IDLE,464.9,98.1,-26.393,7.55e-7,true,,2025-01-01T00:00:00.000Z,SYNC,133.5,20.5,109.282,2.52e-7,false,,2025-01-01T00:00:00.000Z,WARN,473.8,63.9,16.031,9.43e-7,true,,2025-01-01T00:00:00.000Z,WARN,500.2,11.9,-27.775,6.36e-7,true,,2025-01-01T00:00:00.000Z,OK,1086.7,15.9,4.250,0.37e-7,false,,2025-01-01T00:00:00.000Z,SYNC,1343.1,62.3,35.825,9.40e-7,true,,2025-01-01T00:00:00.000Z,OK,646.6,4.0,-17.694,0.95e-7,true,,2025-01-01T00:00:00.000Z,OK,1178.6,12.0,73.887,5.67e-7,true,,2025-01-01T00:00:00.000Z,OK,397.5,54.7,92.510,0.89e-7,true,,2025-01-01T00:00:00.000Z,IDLE,675.7,91.9,-3.238,0.61e-7,false,,2025-01-01T00:00:00.000Z,WARN,730.4,68.1,56.440,1.29e-7,false,,2025-01-01T00:00:00.000Z,OK,888.0,16.1,38.610,5.64e-7,true,,2025-01-01T00:00:00.000Z,IDLE,376.0,74.3",
      "65.513,6.23e-7,true,,2025-01-01T00:00:01.000Z,WARN,252.4,82.4,-15.554,2.43e-7,true,null,2025-01-01T00:00:01.000Z,OK,857.5,13.3,64.097,1.88e-7,true,,2025-01-01T00:00:01.000Z,WARN,794.0,14.4,22.825,5.23e-7,true,,2025-01-01T00:00:01.000Z,WARN,562.5,94.7,17.918,4.38e-7,true,,2025-01-01T00:00:01.000Z,IDLE,812.1,3.9,-12.230,3.91e-7,true,,2025-01-01T00:00:01.000Z,OK,1390.5,81.1,-14.416,9.57e-7,true,,2025-01-01T00:00:01.000Z,IDLE,506.6,51.4,-9.895,8.96e-7,true,,2025-01-01T00:00:01.000Z,SYNC,421.1,40.6,91.274,1.83e-7,true,,2025-01-01T00:00:01.000Z,SYNC,466.7,76.4,50.652,3.67e-7,true,null,2025-01-01T00:00:01.000Z,IDLE,705.9,14.9,26.600,7.34e-7,true,,2025-01-01T00:00:01.000Z,SYNC,1136.0,52.3,62.530,0.73e-7,false,,2025-01-01T00:00:01.000Z,SYNC,550.3,48.6,75.397,1.51e-7,true,,2025-01-01T00:00:01.000Z,WARN,710.4,61.1,38.420,6.69e-7,true,,2025-01-01T00:00:01.000Z,WARN,250.8,34.1,66.783,6.40e-7,true,,2025-01-01T00:00:01.000Z,SYNC,1356.4,73.9",
      "-1.383,3.11e-7,true,,2025-01-01T00:00:02.000Z,SYNC,216.4,23.3,101.046,1.00e-7,true,null,2025-01-01T00:00:02.000Z,OK,398.8,80.2,109.308,2.66e-7,true,,2025-01-01T00:00:02.000Z,IDLE,605.1,48.7,64.687,1.83e-7,true,,2025-01-01T00:00:02.000Z,SYNC,709.1,99.7,22.106,0.14e-7,true,,2025-01-01T00:00:02.000Z,IDLE,560.5,7.7,47.500,3.17e-7,true,,2025-01-01T00:00:02.000Z,SYNC,906.9,42.3,24.002,6.76e-7,true,,2025-01-01T00:00:02.000Z,IDLE,1314.7,43.6,73.213,7.04e-7,true,,2025-01-01T00:00:02.000Z,WARN,853.2,38.4,29.999,1.77e-7,true,,2025-01-01T00:00:02.000Z,WARN,861.1,73.8,83.269,5.43e-7,true,,2025-01-01T00:00:02.000Z,IDLE,1.0,32.5,-25.827,0.54e-7,true,,2025-01-01T00:00:02.000Z,WARN,163.6,85.3,108.027,9.66e-7,true,,2025-01-01T00:00:02.000Z,WARN,885.6,95.2,-24.782,1.44e-7,true,,2025-01-01T00:00:02.000Z,IDLE,1273.6,95.1,102.422,9.43e-7,true,null,2025-01-01T00:00:02.000Z,WARN,114.5,67.7,74.222,6.87e-7,true,,2025-01-01T00:00:02.000Z,WARN,620.7,73.3",
      "23.725,1.65e-7,true,,2025-01-01T00:00:03.000Z,WARN,1386.6,4.6,54.749,7.12e-7,true,,2025-01-01T00:00:03.000Z,OK,1005.9,15.8,22.572,3.70e-7,true,,2025-01-01T00:00:03.000Z,SYNC,212.1,68.4,67.756,3.92e-7,true,,2025-01-01T00:00:03.000Z,WARN,574.9,48.0,17.512,7.39e-7,true,,2025-01-01T00:00:03.000Z,WARN,759.5,28.9,-2.044,8.62e-7,true,,2025-01-01T00:00:03.000Z,SYNC,1239.4,3.9,106.472,9.88e-7,true,,2025-01-01T00:00:03.000Z,IDLE,759.3,81.9,98.884,7.81e-7,true,,2025-01-01T00:00:03.000Z,WARN,1082.6,57.3,94.815,6.12e-7,true,,2025-01-01T00:00:03.000Z,OK,128.5,98.4,-4.599,5.93e-7,true,,2025-01-01T00:00:03.000Z,OK,1231.4,36.4,57.593,3.77e-7,true,null,2025-01-01T00:00:03.000Z,OK,494.3,56.8,39.165,3.24e-7,true,null,2025-01-01T00:00:03.000Z,SYNC,1338.3,29.3,-3.739,5.45e-7,false,,2025-01-01T00:00:03.000Z,SYNC,28.4,83.0,97.343,1.91e-7,true,,2025-01-01T00:00:03.000Z,IDLE,84.4,30.0,-15.521,6.09e-7,false,,2025-01-01T00:00:03.000Z,WARN,421.1,16.8"
    ],
    "githubUrl": "https://github.com/CyrusNuevoDia/supacsv/blob/master/datasets/prepare.ts#L237",
    "githubLabel": "View generator on GitHub",
    "presetId": "wide"
  },
  "i18n-catalog-utf8.csv": {
    "lines": [
      "sku,locale,product,description,warehouse,color,badge,seller,quantity,search_terms",
      "SKU-0,ru-RU,Термокружка,\"Двойные стенки сохраняют тепло, крышка плотно закрывается. \"\"Термокружка\"\", Двойные стенки сохраняют тепло, крышка плотно закрывается.\",Казань,синий,👨‍👩‍👧‍👦,Казань · Atelier,449,\"Термокружка, синий, Казань\"",
      "SKU-1,ko-KR,휴대용 조명,\"가볍고 밝은 조명, 야외와 실내에서 사용할 수 있습니다. \"\"휴대용 조명\"\", 가볍고 밝은 조명, 야외와 실내에서 사용할 수 있습니다.\",부산,연두색,👨‍👩‍👧‍👦,부산 · Atelier,379,\"휴대용 조명, 연두색, 부산\"",
      "SKU-2,fr-FR,Cafetière émaillée,\"Poignée en hêtre, finition soignée et filtre réutilisable. \"\"Cafetière émaillée\"\", Poignée en hêtre, finition soignée et filtre réutilisable.\",Lyon,crème,👩‍💻,Lyon · Atelier,332,\"Cafetière émaillée, crème, Lyon\"",
      "SKU-3,zh-CN,无线降噪耳机,\"佩戴舒适，声音清晰；适合通勤、旅行和日常使用。 \"\"无线降噪耳机\"\", 佩戴舒适，声音清晰；适合通勤、旅行和日常使用。\",杭州,青绿,🧑🏼‍🚀,杭州 · Atelier,325,\"无线降噪耳机, 青绿, 杭州\""
    ],
    "githubUrl": "https://github.com/CyrusNuevoDia/supacsv/blob/master/datasets/prepare.ts#L263",
    "githubLabel": "View generator on GitHub"
  },
  "airports.csv": {
    "lines": [
      "\"id\",\"ident\",\"type\",\"name\",\"latitude_deg\",\"longitude_deg\",\"elevation_ft\",\"continent\",\"iso_country\",\"iso_region\",\"municipality\",\"scheduled_service\",\"icao_code\",\"iata_code\",\"gps_code\",\"local_code\",\"home_link\",\"wikipedia_link\",\"keywords\"",
      "6523,\"00A\",\"heliport\",\"Total RF Heliport\",40.070985,-74.933689,11,\"NA\",\"US\",\"US-PA\",\"Bensalem\",\"no\",,,\"K00A\",\"00A\",\"https://www.penndot.pa.gov/TravelInPA/airports-pa/Pages/Total-RF-Heliport.aspx\",,",
      "323361,\"00AA\",\"small_airport\",\"Aero B Ranch Airport\",38.704022,-101.473911,3435,\"NA\",\"US\",\"US-KS\",\"Leoti\",\"no\",,,\"00AA\",\"00AA\",,,",
      "6524,\"00AK\",\"small_airport\",\"Lowell Field\",59.947733,-151.692524,450,\"NA\",\"US\",\"US-AK\",\"Anchor Point\",\"no\",,,\"00AK\",\"00AK\",,,",
      "6525,\"00AL\",\"small_airport\",\"Epps Airpark\",34.86479949951172,-86.77030181884766,820,\"NA\",\"US\",\"US-AL\",\"Harvest\",\"no\",,,\"00AL\",\"00AL\",,,"
    ],
    "githubUrl": "https://github.com/davidmegginson/ourairports-data/blob/main/airports.csv",
    "githubLabel": "View full file on GitHub",
    "downloadUrl": "https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/airports.csv"
  },
  "titanic.csv": {
    "lines": [
      "PassengerId,Survived,Pclass,Name,Sex,Age,SibSp,Parch,Ticket,Fare,Cabin,Embarked",
      "1,0,3,\"Braund, Mr. Owen Harris\",male,22,1,0,A/5 21171,7.25,,S",
      "2,1,1,\"Cumings, Mrs. John Bradley (Florence Briggs Thayer)\",female,38,1,0,PC 17599,71.2833,C85,C",
      "3,1,3,\"Heikkinen, Miss. Laina\",female,26,0,0,STON/O2. 3101282,7.925,,S",
      "4,1,1,\"Futrelle, Mrs. Jacques Heath (Lily May Peel)\",female,35,1,0,113803,53.1,C123,S"
    ],
    "githubUrl": "https://github.com/datasciencedojo/datasets/blob/master/titanic.csv",
    "githubLabel": "View full file on GitHub",
    "downloadUrl": "https://raw.githubusercontent.com/datasciencedojo/datasets/master/titanic.csv"
  },
  "titanic.tsv": {
    "lines": [
      "PassengerId\tSurvived\tPclass\tName\tSex\tAge\tSibSp\tParch\tTicket\tFare\tCabin\tEmbarked",
      "1\t0\t3\tBraund, Mr. Owen Harris\tmale\t22\t1\t0\tA/5 21171\t7.25\t\tS",
      "2\t1\t1\tCumings, Mrs. John Bradley (Florence Briggs Thayer)\tfemale\t38\t1\t0\tPC 17599\t71.2833\tC85\tC",
      "3\t1\t3\tHeikkinen, Miss. Laina\tfemale\t26\t0\t0\tSTON/O2. 3101282\t7.925\t\tS",
      "4\t1\t1\tFutrelle, Mrs. Jacques Heath (Lily May Peel)\tfemale\t35\t1\t0\t113803\t53.1\tC123\tS"
    ],
    "githubUrl": "https://github.com/CyrusNuevoDia/supacsv/blob/master/datasets/prepare.ts#L68",
    "githubLabel": "View generator on GitHub"
  },
  "customers-1000000.csv": {
    "lines": [
      "Index,Customer Id,First Name,Last Name,Company,City,Country,Phone 1,Phone 2,Email,Subscription Date,Website",
      "1,ffeCAb7AbcB0f07,Jared,Jarvis,Sanchez-Fletcher,Hatfieldshire,Eritrea,274.188.8773x41185,001-215-760-4642x969,gabriellehartman@benjamin.com,2021-11-11,https://www.mccarthy.info/",
      "2,b687FfC4F1600eC,Marie,Malone,Mckay PLC,Robertsonburgh,Botswana,283-236-9529,(189)129-8356x63741,kstafford@sexton.com,2021-05-14,http://www.reynolds.com/",
      "3,9FF9ACbc69dcF9c,Elijah,Barrera,Marks and Sons,Kimbury,Barbados,8252703789,459-916-7241x0909,jeanettecross@brown.com,2021-03-17,https://neal.com/",
      "4,b49edDB1295FF6E,Sheryl,Montgomery,\"Kirby, Vaughn and Sanders\",Briannaview,Antarctica (the territory South of 60 deg S),425.475.3586,(392)819-9063,thomassierra@barrett.com,2020-09-23,https://www.powell-bryan.com/"
    ],
    "githubUrl": "https://github.com/gakudo-ai/open-datasets/blob/main/customers-100000.csv",
    "githubLabel": "View source file on GitHub",
    "downloadLabel": "Download 100,000-row source CSV",
    "downloadUrl": "https://raw.githubusercontent.com/gakudo-ai/open-datasets/refs/heads/main/customers-100000.csv"
  },
  "customers-10000000.csv": {
    "lines": [
      "Index,Customer Id,First Name,Last Name,Company,City,Country,Phone 1,Phone 2,Email,Subscription Date,Website",
      "1,ffeCAb7AbcB0f07,Jared,Jarvis,Sanchez-Fletcher,Hatfieldshire,Eritrea,274.188.8773x41185,001-215-760-4642x969,gabriellehartman@benjamin.com,2021-11-11,https://www.mccarthy.info/",
      "2,b687FfC4F1600eC,Marie,Malone,Mckay PLC,Robertsonburgh,Botswana,283-236-9529,(189)129-8356x63741,kstafford@sexton.com,2021-05-14,http://www.reynolds.com/",
      "3,9FF9ACbc69dcF9c,Elijah,Barrera,Marks and Sons,Kimbury,Barbados,8252703789,459-916-7241x0909,jeanettecross@brown.com,2021-03-17,https://neal.com/",
      "4,b49edDB1295FF6E,Sheryl,Montgomery,\"Kirby, Vaughn and Sanders\",Briannaview,Antarctica (the territory South of 60 deg S),425.475.3586,(392)819-9063,thomassierra@barrett.com,2020-09-23,https://www.powell-bryan.com/"
    ],
    "githubUrl": "https://github.com/gakudo-ai/open-datasets/blob/main/customers-100000.csv",
    "githubLabel": "View source file on GitHub",
    "downloadLabel": "Download 100,000-row source CSV",
    "downloadUrl": "https://raw.githubusercontent.com/gakudo-ai/open-datasets/refs/heads/main/customers-100000.csv"
  }
};
